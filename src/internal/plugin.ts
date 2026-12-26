/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { SourceMapPayload } from 'node:module';
import { join, resolve } from 'node:path';
import type { UnpluginFactory } from 'unplugin';
import { KeywordAllocation } from './allocation.js';
import { setupBunKeywords } from './bun-keywords.js';
import { PLUGIN_NAME, VIRTUAL_MODULE_ID } from './constants.js';
import { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedDependencies } from './discovery.js';
import {
  checkForwardedProperties,
  type ForwardedModule,
} from './forwarded-properties.js';
import { writeText } from './generated-files.js';
import { KeywordGraph, type ModuleFacts } from './graph.js';
import { LateKeywords } from './late-keywords.js';
import { keywordSnapshot, mergeKeywords, type Namespace } from './model.js';
import {
  keywordGroupRoute,
  keywordRoute,
  parseKeywordBinding,
  renderBinding,
} from './modules.js';
import {
  type NativeCompilation,
  type NativeCompiler,
  NativeKeywordBuild,
} from './native-keywords.js';
import { type Options, validateOptions } from './options.js';
import {
  checkServedMaps,
  externalKeyword,
  isKeywordRequest,
  mapHeader,
  rejectKeywordExternals,
  verifyExportMap,
} from './output-guards.js';
import { type ConfigureOutput, createOutputHooks } from './output-lifecycle.js';
import { type SetupPlugin, supportsFramework } from './registration.js';
import { provideRspackChildVirtualModules } from './rspack-child.js';
import {
  COMPONENT_FILE,
  COMPONENT_SOURCE_ID,
  DECLARATION_SOURCE_ID,
  JSX_SOURCE_FILE,
  NON_SCRIPT_COMPONENT_REQUEST,
  RUNTIME_SOURCE_ID,
  TYPED_SOURCE_FILE,
  VUE_TEMPLATE_REQUEST,
} from './source-id.js';
import {
  transformAotSource,
  transformDevelopmentCode,
  transformWithBindings,
} from './transform.js';
import {
  KEYWORD_VIRTUAL_ID,
  SOURCE_KEYWORD_MODULE,
  UNRESOLVED_KEYWORD_MODULE,
  VirtualKeywords,
  viteDevelopmentId,
} from './virtual-keywords.js';
import type { ViteKeywords } from './vite-keywords.js';
import { originalObjectChecks, viteSource } from './vite-source.js';
import { WatchAnalysis } from './watch-analysis.js';

export type { Options } from './options.js';

const ANALYSIS_VERSION = 2;
const NATIVE_MODULE = /^~keywords(?:-internal)?(?:\/|$)/;
const VITE_DEV_MODULE = /^\0~keywords-internal\//;

type Scope = {
  meta?: { watchMode?: boolean };
  environment?: { config?: { consumer?: string } };
  resolve?: (
    source: string,
    importer: string,
  ) => Promise<{ id: string } | null>;
  getModuleInfo?: (id: string) => unknown;
  getCombinedSourcemap?: () => SourceMapPayload;
  getNativeBuildContext?:
    | (() => {
        framework: string;
        compilation?: object | undefined;
        build?: object | undefined;
      })
    | undefined;
};

interface KeywordProject {
  root: string;
  serve?: boolean;
  treeshake?: boolean;
  inventory?: () => DeclarationInventory;
  inventoryScope?: string;
  deferInventory?: boolean;
  onError?: (error: unknown) => void;
  registration?: SetupPlugin;
  live?: ViteKeywords | undefined;
  configureOutput?: ConfigureOutput;
  analysis?: WatchAnalysis;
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
  let analysis = project?.analysis;
  let keywordifiedDependencies: string[] = [];
  let root = project?.root ?? process.cwd();
  let serve = project?.serve ?? false;
  const sharedRollup = !project && framework === 'rollup';
  const virtualKeywords = new VirtualKeywords(secret);
  const late = new LateKeywords(secret);
  const outputEngine =
    framework === 'rollup' || framework === 'rolldown' || framework === 'vite';
  const nativeEngine = framework === 'webpack' || framework === 'rspack';
  const nativeBuild = nativeEngine
    ? new NativeKeywordBuild(secret, isDev, virtualKeywords, late)
    : undefined;
  const bunConfigurations = new WeakMap<
    object,
    ReturnType<typeof setupBunKeywords>
  >();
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
      (cached.keywordAnalysisVersion !== ANALYSIS_VERSION ||
        cached.keywordDevelopment !== isDev ||
        !('keywordObjectGraph' in cached))
    )
      return true;
    for (const [specifier, { id, external }] of Object.entries(
      resolvedSources,
    )) {
      if (
        !external &&
        NATIVE_MODULE.test(specifier) &&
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
  const flagNativeFailure = (context: Scope, error: unknown): void => {
    if (!(error instanceof KeywordError)) return;
    const compilation = nativeBuild && buildScope(context);
    if (compilation) nativeBuild.block(compilation);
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
  const completeOutput = async (
    context: Scope,
    ids: Iterable<string>,
  ): Promise<void> => {
    if (serve) return;
    const plan = allocation(context);
    const graph = new KeywordGraph(plan);
    // Rollup restores cached resolutions explicitly. Rolldown replays its
    // transforms. Raw shared registrations have no single owning graph.
    const active =
      project && context.meta?.watchMode ? new Set<string>() : undefined;
    for (const id of ids) {
      const route = virtualKeywords.get(id);
      if (route) {
        active?.add(id);
        graph.binding(route);
      }
      const info = context.getModuleInfo?.(id) as
        | { meta?: ModuleFacts }
        | undefined;
      graph.module(id, info?.meta);
    }
    if (active) virtualKeywords.retain(active);
    analysis?.retain(graph.declarations);
    if (graph.forwarded.size)
      await checkForwardedProperties(
        plan,
        graph.forwarded,
        (id) => context.getModuleInfo?.(id) as ForwardedModule | null,
        async (source, id) => (await context.resolve?.(source, id))?.id,
      );
    plan.complete(graph.runtime, 'counter');
    late.prepare(plan, graph.runtime.local);
    inventoryForBuild()?.replace(graph.declarations, project?.inventoryScope);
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
  const flushDeclarations = async (error?: unknown): Promise<void> => {
    const inventory = inventoryForBuild();
    if (error || !inventory) return;
    if (!project?.deferInventory) await inventory.flush();
  };
  const mapPath = (projectRoot = root): string | undefined =>
    exportMap && !serve
      ? resolve(
          projectRoot,
          typeof exportMap === 'string' ? exportMap : 'keywords.json',
        )
      : undefined;
  const verifyNativeMap = (compiler: NativeCompiler): void => {
    if (compiler.outputPath)
      verifyExportMap(mapPath(compiler.context), { dir: compiler.outputPath });
  };
  const writeMap = async (context: Scope): Promise<void> => {
    const file = mapPath();
    if (file) await writeText(file, allocation(context).mapText(), mapHeader);
  };
  const outputHooks = createOutputHooks({
    framework,
    treeshake: project?.treeshake !== false,
    configure: project?.configureOutput,
    allocation,
    late,
    mapPath,
    writeMap,
    publishMap: Boolean(exportMap),
  });
  async function finishOutput(
    this: Scope & { getModuleIds(): Iterable<string> },
    error?: unknown,
  ) {
    if (!error) await completeOutput(this, this.getModuleIds());
    else analysis?.retain();
    await flushDeclarations(error);
  }
  return {
    // These hosts can include the unplugin name in their emitted namespace.
    name: !isDev && framework === 'bun' ? 'virtual-modules' : PLUGIN_NAME,
    enforce: 'post',
    buildStart() {
      if (framework === 'rolldown' && (this as Scope).meta?.watchMode)
        analysis ??= new WatchAnalysis();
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
      const native = (this as Scope).getNativeBuildContext?.();
      const compilation = native?.compilation as NativeCompilation | undefined;
      if (compilation?.errors?.length) return;
      if (nativeBuild && compilation)
        inventoryForBuild()?.replace(nativeBuild.declarations(compilation));
      await flushDeclarations();
      await writeMap(this);
    },
    rollup: {
      shouldTransformCachedModule: restoreCachedRoutes,
      ...outputHooks,
      buildEnd: finishOutput,
    },
    rolldown: {
      ...outputHooks,
      buildEnd: finishOutput,
    },
    vite: {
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
          if (Array.isArray(external)) rejectKeywordExternals(external);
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
      async configResolved(config) {
        root = resolve(config.root);
        serve = config.command === 'serve';
        if (serve) await checkServedMaps(root, exportMap);
        if (config.publicDir && config.build.copyPublicDir)
          verifyExportMap(mapPath(), { dir: config.publicDir });
        onError = (error) => config.logger.error(String(error));
      },
      buildEnd: finishOutput,
    },
    bun: {
      setup(build) {
        const scope = {
          getNativeBuildContext: () => ({ framework: 'bun', build }),
        };
        const verify = setupBunKeywords(build, {
          isDev,
          registration: project?.registration,
          root: () => root,
          mapPath,
          allocation: () => allocation(scope),
          virtualKeywords,
          async finish() {
            await flushDeclarations();
            await writeMap(scope);
          },
        });
        bunConfigurations.set(build, verify);
      },
    },
    webpack(compiler) {
      nativeBuild?.register(compiler, () => verifyNativeMap(compiler));
      compiler.hooks.afterCompile.tap(
        PLUGIN_NAME,
        (compilation: { fileDependencies: Set<string> }) => {
          nativeBuild?.removeVirtualFiles(compilation);
        },
      );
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
            ? [NATIVE_MODULE, KEYWORD_VIRTUAL_ID]
            : NATIVE_MODULE,
        },
      },
      async handler(id) {
        try {
          // Vite's dependency scan can resolve the source import before
          // transforms run. Only transformed bindings may actually load.
          if (framework === 'vite' && SOURCE_KEYWORD_MODULE.test(id))
            return UNRESOLVED_KEYWORD_MODULE;
          live?.ensureActive();
          if (nativeBindingRoute && KEYWORD_VIRTUAL_ID.test(id)) {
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
          if (live) return await live.developmentId(id);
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
          flagNativeFailure(this as Scope, error);
          this.error(String(error));
          return null;
        }
      },
    },
    load: {
      filter: {
        id: {
          include: live
            ? [viteDevelopmentId, UNRESOLVED_KEYWORD_MODULE]
            : framework === 'vite'
              ? [KEYWORD_VIRTUAL_ID, VITE_DEV_MODULE, UNRESOLVED_KEYWORD_MODULE]
              : KEYWORD_VIRTUAL_ID,
        },
      },
      async handler(id) {
        try {
          if (id === UNRESOLVED_KEYWORD_MODULE)
            throw new KeywordError(
              'INVALID_MODULE',
              'Keyword imports require a static source binding.',
            );
          if (live)
            return await live.renderDevelopmentId(
              id,
              (this as Scope).environment?.config?.consumer === 'client',
            );
          const route =
            serve && VITE_DEV_MODULE.test(id)
              ? parseKeywordBinding(id.slice(1), true)
              : virtualKeywords.get(id);
          if (!route) {
            throw new KeywordError(
              'INVALID_MODULE',
              'Cannot load an unresolved keyword binding.',
            );
          }
          if (nativeBuild) {
            const compilation = buildScope(this);
            if (!compilation) throw externalKeyword();
            const native = this.getNativeBuildContext?.();
            return nativeBuild.render(
              compilation,
              id,
              route,
              native?.framework === 'webpack'
                ? native.loaderContext
                : undefined,
            );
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
          flagNativeFailure(this as Scope, error);
          this.error(String(error));
          return null;
        }
      },
    },
    transform: {
      ...(outputEngine && framework !== 'vite' && { order: 'post' as const }),
      filter: {
        id:
          framework === 'vite'
            ? {
                include: [
                  RUNTIME_SOURCE_ID,
                  COMPONENT_SOURCE_ID,
                  VUE_TEMPLATE_REQUEST,
                ],
                exclude: [DECLARATION_SOURCE_ID, NON_SCRIPT_COMPONENT_REQUEST],
              }
            : { include: RUNTIME_SOURCE_ID, exclude: DECLARATION_SOURCE_ID },
      },
      async handler(code, id) {
        const file = id.split('?')[0]!;
        try {
          const native = this.getNativeBuildContext?.();
          const development = serve || isDev;
          const aot =
            native?.framework === 'bun' &&
            bunConfigurations.get(native.build)?.();
          const inventory = nativeBuild ? undefined : inventoryForBuild();
          const component = COMPONENT_FILE.test(file) && !file.endsWith('.mdx');
          const vueTemplate = VUE_TEMPLATE_REQUEST.test(id);
          const authored =
            framework === 'vite' &&
            (component || vueTemplate || TYPED_SOURCE_FILE.test(file))
              ? await viteSource(
                  this as Scope & typeof this,
                  root,
                  id,
                  code,
                  !!inventory,
                )
              : undefined;
          const templateBindings = authored?.bindings;
          const transform = () =>
            aot && TYPED_SOURCE_FILE.test(file)
              ? transformAotSource(code, file, nativeBindingRoute!)
              : development
                ? transformDevelopmentCode(code, file, templateBindings)
                : transformWithBindings(
                    code,
                    file,
                    nativeBindingRoute,
                    nativeGroupRoute,
                    templateBindings,
                  );
          if (
            nativeBuild &&
            (native?.framework === 'webpack' || native?.framework === 'rspack')
          )
            return nativeBuild.transform(native, code, transform);
          const result =
            analysis && !component && !vueTemplate
              ? analysis.transform(id, code, transform)
              : transform();
          let objectChecks = result?.objectChecks;
          if (
            objectChecks &&
            framework === 'vite' &&
            (TYPED_SOURCE_FILE.test(file) ||
              JSX_SOURCE_FILE.test(file) ||
              component ||
              vueTemplate)
          )
            objectChecks = originalObjectChecks(objectChecks, this as Scope);
          if (live)
            live.record(
              id,
              result
                ? { runtimeKeywords: result.runtimeKeywords, objectChecks }
                : undefined,
            );
          else if (!nativeBuild && (!outputEngine || serve))
            allocation(this).setObjectChecks(id, objectChecks);
          let keys = result?.keywords;
          if (inventory && authored?.keys)
            keys = mergeKeywords(
              keys ? [keys, authored.keys] : [authored.keys],
            );
          if (serve || framework === 'bun')
            inventory?.update(inventoryId(id), keys);
          if (serve) inventory?.schedule(onError);
          if (!keys) return null;
          if (framework === 'bun' || serve)
            return { code: result?.code ?? code, map: result?.map };
          return {
            code: result?.code ?? code,
            map: result?.map,
            meta: {
              keywordAnalysisVersion: ANALYSIS_VERSION,
              keywordDevelopment: development,
              keywordInventory: keywordSnapshot(keys),
              keywordForwarded: result?.forwarded ?? [],
              keywordObjectGraph: objectChecks ?? null,
            },
          };
        } catch (error) {
          flagNativeFailure(this as Scope, error);
          this.error(String(error));
          return null;
        }
      },
    },
    watchChange(id, { event }) {
      if (live) live.removeFile(id);
      else if (serve) allocation(this).removeObjectChecks(id);
      if (serve && event === 'delete') {
        const inventory = inventoryForBuild();
        inventory?.removeFile(inventoryId(id));
        inventory?.schedule(onError);
      }
    },
  };
};

export const unpluginFactory: UnpluginFactory<Options, false> =
  createKeywordPlugin;
