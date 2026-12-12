/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { realpathSync } from 'node:fs';
import { SourceMap, type SourceMapPayload } from 'node:module';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, types as t } from '@babel/core';
import type { UnpluginFactory } from 'unplugin';
import { KeywordAllocation, keywordMapHeader } from './allocation.js';
import {
  type ChunkImports,
  type GeneratedBundle,
  literalSpecifier,
  type OutputPruner,
  projectKeywordImports,
  reconcileKeywordImports,
} from './chunk-pruning.js';
import { PLUGIN_NAME, VIRTUAL_MODULE_ID } from './constants.js';
import { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedDependencies } from './discovery.js';
import { isMissing, readText, verifyGeneratedFile, writeText } from './io.js';
import { LateKeywords, verifyFinalKeywords } from './late-keywords.js';
import {
  emptyKeywords,
  type KeywordSet,
  mergeKeywords,
  type Namespace,
  namespaces,
  type ObjectPropertyGraph,
} from './model.js';
import {
  addBinding,
  isKeywordModule,
  keywordGroupRoute,
  keywordRoute,
  parseKeywordBinding,
  renderBinding,
} from './modules.js';
import {
  type NativeCompiler,
  NativeKeywordBuild,
  type NativeModuleMetadata,
} from './native-keywords.js';
import { type Options, validateOptions } from './options.js';
import { type SetupPlugin, supportsFramework } from './registration.js';
import { provideRspackChildVirtualModules } from './rspack-child.js';
import {
  bundleParserOptions,
  extractSourceKeywords,
  keywordCandidate,
  transformDevelopmentCode,
  transformWithBindings,
} from './transform.js';
import { keywordVirtualId, VirtualKeywords } from './virtual-keywords.js';
import type { ViteKeywords } from './vite-keywords.js';

export type { Options } from './options.js';

const runtimeId =
  /^\0(?:[^?]*[/\\])?[^./\\?]+(?:\?.*)?$|\.(?:[cm]?[jt]s|[jt]sx)(?:$|\?)/;
const declarationId = /\.d\.[cm]?ts(?:$|\?)/;
const typedId = /\.(?:[cm]?ts|tsx)$/;
const nativeModule = /^~keywords(?:-internal)?(?:\/|$)/;
const viteDevModule = /^\0~keywords-internal\//;
const mapHeader = Buffer.from(keywordMapHeader);

const isKeywordRequest = (id: string): boolean =>
  isKeywordModule(id) || keywordVirtualId.test(id);

const externalKeyword = (): KeywordError =>
  new KeywordError(
    'INVALID_MODULE',
    'An unresolved keyword import reached an application bundle. Check external settings and plugin order.',
  );

const rejectKeywordExternals = (external?: readonly string[]): void => {
  // Bun can skip resolveId for exact matches in its external list.
  if (external?.some((id) => !id.includes('*') && isKeywordRequest(id))) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Keyword imports must be bundled. Remove keyword modules from the external list.',
    );
  }
};

type OutputBundle = Record<
  string,
  {
    type: string;
    code?: string;
    imports?: string[];
    dynamicImports?: string[];
  }
>;

interface OutputPaths {
  dir?: string | undefined;
  file?: string | undefined;
  sourcemapFile?: string | undefined;
}

// Outputs may be missing before the build. Resolve any existing ancestor so
// a symlink to an output directory does not bypass the check.
const canonicalPath = (file: string): string => {
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
    const parent = dirname(file);
    return parent === file ? file : join(canonicalPath(parent), basename(file));
  }
};

const verifyOutput = (bundle: OutputBundle): void => {
  for (const output of Object.values(bundle)) {
    if (
      output.type === 'chunk' &&
      (output.imports?.some(isKeywordRequest) ||
        output.dynamicImports?.some(isKeywordRequest))
    ) {
      throw externalKeyword();
    }
    if (output.type === 'chunk' && output.code)
      verifyFinalKeywords(output.code);
  }
};

const verifyBufferedImports = (code: string): void => {
  verifyFinalKeywords(code);
  if (
    !/\0|\\(?:0|x00|u0000|u\{0+\})/.test(code) &&
    !keywordCandidate.test(code)
  )
    return;
  const ast = parseSync(code, {
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
    parserOpts: bundleParserOptions,
  });
  if (!ast) return;
  t.traverseFast(ast, (node) => {
    if (
      t.isImportDeclaration(node) ||
      t.isExportNamedDeclaration(node) ||
      t.isExportAllDeclaration(node) ||
      t.isImportExpression(node)
    ) {
      const specifier = node.source && literalSpecifier(node.source);
      if (specifier && isKeywordRequest(specifier)) throw externalKeyword();
    }
    if (t.isCallExpression(node) && node.arguments.length === 1) {
      const specifier = literalSpecifier(node.arguments[0]!);
      if (
        specifier &&
        (keywordVirtualId.test(specifier) ||
          (t.isIdentifier(node.callee) &&
            ['require', '__require'].includes(node.callee.name) &&
            isKeywordModule(specifier)))
      )
        throw externalKeyword();
    }
  });
};

type Scope = {
  environment?: { config?: { consumer?: string } };
  getModuleInfo?: (id: string) => unknown;
  getCombinedSourcemap?: () => SourceMapPayload;
  getNativeBuildContext?:
    | (() => {
        framework: string;
        compilation?: object | undefined;
        build?: object | undefined;
        loaderContext?: { _module?: NativeModuleMetadata } | undefined;
      })
    | undefined;
};

const originalObjectChecks = (
  graph: ObjectPropertyGraph,
  context: Scope,
): ObjectPropertyGraph => {
  const payload = context.getCombinedSourcemap?.();
  if (!payload?.mappings) return graph;
  const map = new SourceMap(payload);
  return {
    ...graph,
    objects: graph.objects.map((object) => {
      if (object.line === undefined) return object;
      const entry = map.findEntry(object.line - 1, object.column ?? 0);
      if (!('originalSource' in entry) || !entry.originalSource) return object;
      const source = entry.originalSource;
      const file = source.startsWith('file:')
        ? fileURLToPath(source)
        : resolve(dirname(graph.file), source);
      return {
        ...object,
        file,
        line: entry.originalLine + 1,
        column: entry.originalColumn,
      };
    }),
  };
};

interface KeywordProject {
  root: string;
  serve?: boolean;
  treeshake?: boolean;
  inventory?: () => DeclarationInventory;
  inventoryScope?: string;
  onError?: (error: unknown) => void;
  registration?: SetupPlugin;
  live?: ViteKeywords | undefined;
  configureOutput?: (
    prune: OutputPruner,
  ) => (output: object, bundle: GeneratedBundle, isWrite: boolean) => void;
}

interface BunBuildOutput {
  success: boolean;
  outputs: readonly {
    kind: string;
    loader: string;
    text(): Promise<string>;
  }[];
}

export const createKeywordPlugin = (
  options: Options,
  { framework }: { framework: string },
  project?: KeywordProject,
): ReturnType<UnpluginFactory<Options, false>> => {
  validateOptions(options);
  if (!supportsFramework(framework))
    throw new KeywordError(
      'INVALID_OPTIONS',
      `The ${framework} bundler is not supported.`,
    );
  const { isDev, secret, exportMap = false } = options;
  const live = project?.live;
  let keywordifiedDependencies: string[] = [];
  let root = project?.root ?? process.cwd();
  let serve = project?.serve ?? false;
  const sharedRollup = !project && framework === 'rollup';
  const virtualKeywords = new VirtualKeywords(secret);
  const late = new LateKeywords(secret);
  const verifyResolverPriority = (
    first: { name: string; setup: unknown } | undefined,
  ): void => {
    const hasPriority = project?.registration
      ? first?.setup === project.registration.setup
      : first?.name === (isDev ? PLUGIN_NAME : 'virtual-modules');
    if (!hasPriority)
      throw new KeywordError(
        'INVALID_OPTIONS',
        'Place the keyword plugin first when Bun writes bundled output directly.',
      );
  };
  const discardedImports = new WeakMap<object, Map<string, Set<string>>>();
  const outputEngine =
    framework === 'rollup' || framework === 'rolldown' || framework === 'vite';
  const nativeEngine = framework === 'webpack' || framework === 'rspack';
  const nativeBuild = nativeEngine
    ? new NativeKeywordBuild(secret, isDev, virtualKeywords, late)
    : undefined;
  let verifyBunConfig: (() => void) | undefined;
  const usesOpaqueRequests = framework === 'bun' || nativeEngine;
  const nativeBindingRoute = usesOpaqueRequests
    ? (namespace: Namespace, keyword: string) =>
        virtualKeywords.resolve(keywordRoute(namespace, keyword), {
          namespace,
          keyword,
        })
    : undefined;
  const nativeGroupRoute = nativeBindingRoute
    ? (namespace: Namespace, keys: Iterable<string>, table = false) => {
        const ordered = [...keys];
        return virtualKeywords.resolve(
          keywordGroupRoute(namespace, ordered, table),
          {
            namespace,
            keys: ordered,
            ...(table ? { table: true } : { numbered: true }),
          },
        );
      }
    : undefined;
  function restoreCachedRoutes({
    resolvedSources,
    meta: cached,
  }: {
    resolvedSources: Record<string, { id: string; external: boolean | string }>;
    meta: Record<string, unknown>;
  }): true | null {
    if (
      cached.keywordInventory &&
      (cached.keywordDevelopment !== isDev || !('keywordObjectGraph' in cached))
    )
      return true;
    for (const [specifier, { id, external }] of Object.entries(
      resolvedSources,
    )) {
      if (
        !external &&
        nativeModule.test(specifier) &&
        !virtualKeywords.restore(specifier, id, isDev)
      ) {
        return true;
      }
    }
    return null;
  }
  const buildScope = (context: Scope): object | undefined => {
    const native = context.getNativeBuildContext?.();
    return (
      native?.compilation ??
      native?.build ??
      context.environment ??
      // Raw registrations may be shared. The public adapter creates a
      // separate plugin instance for each build.
      (sharedRollup ? context.getModuleInfo : undefined)
    );
  };
  const scopes = new WeakMap<object, KeywordAllocation>();
  // Rollup and Rolldown can supply different hook contexts for the same build.
  const createAllocation = () => new KeywordAllocation(secret, isDev);
  let allocationForBuild = createAllocation();
  const allocation = (context: Scope): KeywordAllocation => {
    const scope = buildScope(context);
    if (!scope) return allocationForBuild;
    if (nativeBuild) return nativeBuild.allocation(scope);
    let current = scopes.get(scope);
    if (!current) {
      current = createAllocation();
      scopes.set(scope, current);
    }
    return current;
  };
  const completeOutput = (context: Scope, ids: Iterable<string>): void => {
    if (serve) return;
    const plan = allocation(context);
    const keys = emptyKeywords();
    for (const id of ids) {
      const route = virtualKeywords.get(id);
      if (route) addBinding(keys, route);
      const info = context.getModuleInfo?.(id) as
        | { meta?: { keywordObjectGraph?: ObjectPropertyGraph | null } }
        | undefined;
      const graph = info?.meta?.keywordObjectGraph;
      if (graph) plan.setObjectChecks(id, graph);
    }
    plan.complete(keys, 'counter');
    late.prepare(plan, keys.local);
  };
  const fixedOrLate = (
    plan: KeywordAllocation,
    namespace: Namespace,
    key: string,
  ) =>
    namespace === 'local'
      ? late.expression(key)
      : JSON.stringify(plan.fixedValue(namespace, key));
  // rules_js sets this for js_binary tools. keyword_ts_project produces
  // declarations as target outputs, so the bundle action owns no type files.
  const managedByBazel = Boolean(process.env.JS_BINARY__TARGET);
  let fallbackInventory: DeclarationInventory | undefined;
  const inventoryForBuild = (): DeclarationInventory | undefined => {
    if (managedByBazel) return;
    if (project?.inventory) return project.inventory();
    fallbackInventory ??= new DeclarationInventory(() =>
      join(root, 'node_modules', VIRTUAL_MODULE_ID),
    );
    return fallbackInventory;
  };
  const inventoryId = (id: string): string =>
    project?.inventoryScope ? `${project.inventoryScope}\0${id}` : id;
  let onError =
    project?.onError ??
    ((error: unknown): void => {
      console.warn(error);
    });
  const flushDeclarations = async (
    error?: unknown,
    ids?: Iterable<string>,
  ): Promise<void> => {
    const inventory = inventoryForBuild();
    if (error || !inventory) return;
    if (ids && !serve) inventory.retain(ids, project?.inventoryScope);
    await inventory.flush();
  };
  const mapPath = (projectRoot = root): string | undefined =>
    exportMap && !serve
      ? resolve(
          projectRoot,
          typeof exportMap === 'string' ? exportMap : 'keywords.json',
        )
      : undefined;
  const verifyMap = (
    path: string | undefined,
    { file, dir, sourcemapFile }: OutputPaths,
    bundle?: OutputBundle,
  ): void => {
    if (!path) return;
    const map = canonicalPath(path);
    const files = file
      ? [
          file,
          sourcemapFile ?? `${file}.map`,
          ...Object.keys(bundle ?? {}).map((asset) =>
            resolve(dirname(file), asset),
          ),
        ]
      : [];
    const fromOutput = dir
      ? relative(canonicalPath(resolve(dir)), map)
      : undefined;
    if (
      (fromOutput !== undefined &&
        fromOutput !== '..' &&
        !fromOutput.startsWith(`..${sep}`) &&
        !isAbsolute(fromOutput)) ||
      files.some((file) => canonicalPath(resolve(file)) === map)
    ) {
      throw new KeywordError(
        'INVALID_OPTIONS',
        'Place the private keyword map outside the bundle outputs.',
      );
    }
    verifyGeneratedFile(path, mapHeader);
  };
  const verifyNativeMap = (compiler: NativeCompiler): void => {
    if (compiler.outputPath)
      verifyMap(mapPath(compiler.context), { dir: compiler.outputPath });
  };
  const writeMap = async (context: Scope): Promise<void> => {
    const file = mapPath();
    if (file) await writeText(file, allocation(context).mapText(), mapHeader);
  };
  const projectedImports = new WeakMap<
    object,
    ReturnType<typeof projectKeywordImports>
  >();
  const outputPruner: OutputPruner = {
    project(output, bundle) {
      const discarded = discardedImports.get(output);
      if (!discarded?.size) return false;
      const projected = projectKeywordImports(bundle, discarded);
      if (!projected.size) return false;
      projectedImports.set(output, projected);
      return true;
    },
    prune(output, bundle, resources, inventories) {
      const discarded = discardedImports.get(output);
      if (!discarded?.size) return;
      const projected = projectedImports.get(output);
      discardedImports.delete(output);
      projectedImports.delete(output);
      return reconcileKeywordImports(
        bundle,
        discarded,
        projected,
        resources,
        inventories,
      );
    },
  };
  const finalizeOutput = project?.configureOutput?.(outputPruner);
  let treeShaking = project?.treeshake !== false;
  const outputHooks = {
    options(input: { treeshake?: unknown }) {
      treeShaking = input.treeshake !== false;
    },
    renderStart(
      output: { format: string; plugins: readonly unknown[] },
      input: { treeshake?: unknown; plugins: readonly unknown[] },
    ) {
      discardedImports.delete(output);
      projectedImports.delete(output);
      const plugins = [...input.plugins, ...output.plugins];
      const isKeywordPlugin = (plugin: unknown): boolean =>
        typeof plugin === 'object' &&
        plugin !== null &&
        'name' in plugin &&
        plugin.name === PLUGIN_NAME;
      // Vite wraps hook objects when adapting its environment to Rolldown.
      const wrappedHook =
        framework === 'vite' && plugins.filter(isKeywordPlugin).length === 1;
      if (
        output.format === 'es' &&
        treeShaking &&
        input.treeshake !== false &&
        !plugins.some((plugin) => {
          if (typeof plugin !== 'object' || !plugin) return false;
          if ('renderDynamicImport' in plugin && plugin.renderDynamicImport)
            return true;
          const hook = 'generateBundle' in plugin && plugin.generateBundle;
          return (
            hook !== outputHooks.generateBundle &&
            !(wrappedHook && isKeywordPlugin(plugin)) &&
            typeof hook === 'object' &&
            hook !== null &&
            'order' in hook &&
            hook.order === 'post'
          );
        })
      )
        discardedImports.set(output, new Map());
    },
    renderChunk: {
      order: 'pre' as const,
      handler(
        this: Scope,
        code: string,
        chunk: ChunkImports,
        options: { sourcemap?: boolean | string },
        output?: { chunks?: Readonly<Record<string, unknown>> },
      ) {
        const discarded = discardedImports.get(options);
        return late.replace(
          code,
          chunk.fileName,
          allocation(this),
          Boolean(options.sourcemap),
          discarded && output?.chunks
            ? { chunk, chunks: output.chunks, discarded }
            : undefined,
        );
      },
    },
    generateBundle: {
      order: 'post' as const,
      async handler(
        this: Scope,
        options: OutputPaths,
        bundle: OutputBundle,
        isWrite: boolean,
      ) {
        const generated = bundle as GeneratedBundle;
        if (finalizeOutput) finalizeOutput(options, generated, isWrite);
        else outputPruner.prune(options, generated);
        verifyOutput(bundle);
        verifyMap(mapPath(), options, bundle);
        if (!isWrite) await writeMap(this);
      },
    },
    ...(exportMap && {
      writeBundle: {
        order: 'post' as const,
        sequential: true,
        handler(this: Scope, options: OutputPaths, bundle: OutputBundle) {
          verifyMap(mapPath(), options, bundle);
          return writeMap(this);
        },
      },
    }),
  };
  const rememberParsed = ({
    id,
    meta: data,
  }: {
    id: string;
    meta: Record<string, unknown>;
  }): void => {
    const inventory = inventoryForBuild();
    if (!inventory) return;
    const keys = data.keywordInventory as
      | Record<keyof KeywordSet, readonly string[]>
      | undefined;
    if (keys)
      inventory.update(inventoryId(id), {
        local: new Set(keys.local),
        public: new Set(keys.public),
        raw: new Set(keys.raw),
      });
  };
  return {
    // These hosts can include the unplugin name in their emitted namespace.
    name: !isDev && framework === 'bun' ? 'virtual-modules' : PLUGIN_NAME,
    enforce: 'post',
    buildStart() {
      const scope = buildScope(this);
      if (scope && !nativeEngine) scopes.set(scope, createAllocation());
      else allocationForBuild = createAllocation();
      const native = this.getNativeBuildContext?.();
      if (native?.framework === 'webpack' || native?.framework === 'rspack') {
        root = resolve(native.compiler.context);
      } else if (native?.framework === 'bun' && native.build.config.root) {
        root = resolve(native.build.config.root);
      }
    },
    async buildEnd(error?: unknown) {
      if (framework === 'bun' || error) return;
      await flushDeclarations();
      await writeMap(this);
    },
    rollup: {
      moduleParsed: rememberParsed,
      shouldTransformCachedModule: restoreCachedRoutes,
      ...outputHooks,
      buildEnd(error) {
        if (!error) completeOutput(this, this.getModuleIds());
        return flushDeclarations(error, this.getModuleIds());
      },
    },
    rolldown: {
      moduleParsed: rememberParsed,
      ...outputHooks,
      buildEnd(error) {
        if (!error) completeOutput(this, this.getModuleIds());
        return flushDeclarations(error, this.getModuleIds());
      },
    },
    vite: {
      moduleParsed: rememberParsed,
      shouldTransformCachedModule({ meta }) {
        return !serve && meta.keywordInventory ? true : null;
      },
      ...outputHooks,
      async config(config) {
        keywordifiedDependencies = [
          ...new Set(
            (
              await getKeywordifiedDependencies(
                resolve(config.root ?? process.cwd()),
              )
            ).flatMap((pkg) => pkg.names),
          ),
        ];
      },
      configEnvironment: {
        order: 'post',
        handler(name, environment) {
          const server =
            (environment.consumer ??
              (name === 'client' ? 'client' : 'server')) === 'server';
          const external = environment.resolve?.external;
          if (
            server &&
            keywordifiedDependencies.length &&
            (external === true ||
              external?.some((entry) =>
                keywordifiedDependencies.some(
                  (dependency) =>
                    entry === dependency || entry.startsWith(`${dependency}/`),
                ),
              ))
          ) {
            throw new KeywordError(
              'INVALID_OPTIONS',
              'Keywordified dependencies must pass through the application bundler. Remove them from server externals.',
            );
          }
          return {
            optimizeDeps: {
              exclude: [
                '~keywords',
                '~keywords/public',
                '~keywords/raw',
                ...keywordifiedDependencies,
              ],
            },
            ...(server && {
              resolve: { noExternal: keywordifiedDependencies },
            }),
          };
        },
      },
      configResolved(config) {
        root = resolve(config.root);
        serve = config.command === 'serve';
        if (config.publicDir && config.build.copyPublicDir)
          verifyMap(mapPath(), { dir: config.publicDir });
        onError = (error) => config.logger.error(String(error));
      },
      buildEnd(error) {
        if (!error) completeOutput(this, this.getModuleIds());
        return flushDeclarations(error, this.getModuleIds());
      },
    },
    bun: {
      setup(build) {
        const config = build.config;
        const checkConfig = (): boolean => {
          const { compile, external, outdir, plugins } = config;
          rejectKeywordExternals(external);
          const writesToDisk = Boolean(outdir || compile);
          if (writesToDisk) verifyResolverPriority(plugins[0]);
          const outfile =
            typeof compile === 'object' ? compile?.outfile : undefined;
          verifyMap(mapPath(resolve(config.root ?? root)), {
            dir: outdir,
            file: outfile && resolve(outdir ?? '.', outfile),
          });
          return writesToDisk;
        };
        let diskOutput = checkConfig();
        // Bun runs onStart during each plugin's setup. Recheck the final
        // configuration at the first source transform, before it emits imports.
        verifyBunConfig = () => {
          diskOutput = checkConfig();
          verifyBunConfig = undefined;
        };
        const scope = {
          getNativeBuildContext: () => ({ framework: 'bun', build }),
        };
        const keys = emptyKeywords();
        let completion:
          | { ok: true }
          | { ok: false; error: unknown }
          | undefined;
        build.onLoad(
          {
            filter: keywordVirtualId,
            namespace: isDev ? PLUGIN_NAME : 'virtual-modules',
          },
          async ({
            path,
            defer,
          }: {
            path: string;
            defer: () => Promise<void>;
          }) => {
            const route = virtualKeywords.get(path);
            if (!route) throw externalKeyword();
            const plan = allocation(scope);
            if (!completion) {
              addBinding(keys, route);
              await defer();
              if (!completion) {
                try {
                  plan.complete(keys, 'counter');
                  completion = { ok: true };
                } catch (error) {
                  completion = { ok: false, error };
                }
              }
            }
            if (!completion.ok) throw completion.error;
            return {
              loader: 'js',
              contents: renderBinding(route, (namespace, key) =>
                JSON.stringify(plan.value(namespace, key)),
              ),
            };
          },
        );
        build.onEnd(async (result: BunBuildOutput) => {
          if (!result.success) return;
          if (!diskOutput)
            for (const output of result.outputs)
              if (
                (output.kind === 'entry-point' || output.kind === 'chunk') &&
                /^[jt]sx?$/.test(output.loader)
              )
                verifyBufferedImports(await output.text());
          await flushDeclarations();
          await writeMap(scope);
        });
      },
    },
    webpack(compiler) {
      nativeBuild?.register(compiler, () => verifyNativeMap(compiler));
      compiler.hooks.normalModuleFactory.tap(
        PLUGIN_NAME,
        (factory: {
          hooks: {
            beforeResolve: {
              tap(
                name: string,
                callback: (request: {
                  request: string;
                  cacheable?: boolean;
                  resolveOptions?: object;
                }) => void,
              ): void;
            };
          };
        }) => {
          factory.hooks.beforeResolve.tap(PLUGIN_NAME, (request) => {
            if (!isKeywordRequest(request.request)) return;
            request.cacheable = false;
            request.resolveOptions = {
              ...request.resolveOptions,
              cache: false,
            };
          });
        },
      );
    },
    rspack(compiler) {
      nativeBuild?.register(compiler, () => verifyNativeMap(compiler));
      provideRspackChildVirtualModules(compiler, isKeywordRequest);
    },
    resolveId: {
      filter: {
        id: {
          include: nativeBindingRoute
            ? [nativeModule, keywordVirtualId]
            : nativeModule,
        },
      },
      handler(id) {
        try {
          live?.ensureActive();
          if (nativeBindingRoute && keywordVirtualId.test(id)) {
            if (virtualKeywords.get(id)) return id;
            throw new KeywordError(
              'INVALID_MODULE',
              'Unknown keyword binding.',
            );
          }
          const route = parseKeywordBinding(id, serve || isDev);
          if (!route) {
            throw new KeywordError(
              'INVALID_MODULE',
              'Keyword imports require a static source binding.',
            );
          }
          if (live)
            return virtualKeywords.resolve(`${id}?${live.generation}`, route);
          // Server-side transforms can outlive this process in the runner cache.
          // Browser modules use short URLs, even with large namespace imports.
          if (
            serve &&
            (this as Scope).environment?.config?.consumer !== 'client'
          )
            return `\0${id}`;
          // Bundlers may derive generated names and comments from the resolved ID.
          return virtualKeywords.resolve(id, route);
        } catch (error) {
          this.error(String(error));
          return null;
        }
      },
    },
    load: {
      filter: {
        id: {
          include:
            framework === 'vite'
              ? [keywordVirtualId, viteDevModule]
              : keywordVirtualId,
        },
      },
      handler(id) {
        try {
          const route =
            serve && viteDevModule.test(id)
              ? parseKeywordBinding(id.slice(1), true)
              : virtualKeywords.get(id);
          if (!route) {
            throw new KeywordError(
              'INVALID_MODULE',
              'Cannot load an unresolved keyword binding.',
            );
          }
          if (live)
            return live.render(
              route,
              (this as Scope).environment?.config?.consumer === 'client',
            );
          if (nativeBuild) {
            const compilation = buildScope(this);
            if (!compilation) throw externalKeyword();
            return nativeBuild.render(compilation, id, route);
          }
          const values = allocation(this);
          if (outputEngine && !serve) {
            return renderBinding(route, (namespace, key) =>
              fixedOrLate(values, namespace, key),
            );
          }
          return renderBinding(route, (namespace, key) =>
            JSON.stringify(values.value(namespace, key)),
          );
        } catch (error) {
          this.error(String(error));
          return null;
        }
      },
    },
    transform: {
      ...(outputEngine && framework !== 'vite' && { order: 'post' as const }),
      filter: { id: { include: runtimeId, exclude: declarationId } },
      async handler(code, id) {
        const file = id.split('?')[0]!;
        try {
          verifyBunConfig?.();
          const development = serve || isDev;
          const result = development
            ? transformDevelopmentCode(code, file)
            : transformWithBindings(
                code,
                file,
                nativeBindingRoute,
                nativeGroupRoute,
              );
          let objectChecks = result?.objectChecks;
          if (
            objectChecks &&
            framework === 'vite' &&
            /\.(?:[cm]?ts|[jt]sx)$/.test(file)
          )
            objectChecks = originalObjectChecks(objectChecks, this as Scope);
          if (live)
            live.record(
              id,
              result
                ? { runtimeKeywords: result.runtimeKeywords, objectChecks }
                : undefined,
            );
          else if (nativeBuild) {
            // Build metadata follows the host's module cache and compilation graph.
            const metadata = (this as Scope).getNativeBuildContext?.()
              ?.loaderContext?._module?.buildInfo;
            if (metadata) {
              if (objectChecks) metadata.keywordObjectGraph = objectChecks;
              else delete metadata.keywordObjectGraph;
            }
          } else if (!outputEngine || serve)
            allocation(this).setObjectChecks(id, objectChecks);
          const inventory = inventoryForBuild();
          let keys = result?.keywords;
          if (
            inventory &&
            framework === 'vite' &&
            id === file &&
            typedId.test(file) &&
            isAbsolute(file)
          ) {
            // Vite's post hook sees JavaScript even for .ts. Type-only uses may
            // have been erased, so read just the file Vite asked to transform.
            const source = await readText(file).catch((error: unknown) => {
              if (isMissing(error)) return undefined;
              throw error;
            });
            if (
              source !== undefined &&
              source !== code &&
              keywordCandidate.test(source)
            ) {
              const original = await extractSourceKeywords(source, file);
              keys = keys ? mergeKeywords([keys, original]) : original;
            }
          }
          inventory?.update(inventoryId(id), keys);
          if (serve) inventory?.schedule(onError);
          if (!result && !keys) return null;
          const native = this.getNativeBuildContext?.();
          if (
            native?.framework === 'webpack' ||
            native?.framework === 'rspack'
          ) {
            native.loaderContext?.cacheable(false);
          }
          return {
            code: result?.code ?? code,
            map: result?.map,
            meta: keys
              ? {
                  keywordDevelopment: development,
                  keywordObjectGraph: objectChecks ?? null,
                  keywordInventory: Object.fromEntries(
                    namespaces.map((ns) => [ns, [...keys[ns]]]),
                  ),
                }
              : {},
          };
        } catch (error) {
          this.error(String(error));
          return null;
        }
      },
    },
    watchChange(id, { event }) {
      if (live) live.removeFile(id);
      else if (serve) allocation(this).removeObjectChecks(id);
      if (event === 'delete') {
        const inventory = inventoryForBuild();
        inventory?.removeFile(inventoryId(id));
        if (serve) inventory?.schedule(onError);
      }
    },
  };
};

export const unpluginFactory: UnpluginFactory<Options, false> =
  createKeywordPlugin;
