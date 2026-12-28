/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join, resolve } from 'node:path';

import type { UnpluginFactory } from 'unplugin';

import type { KeywordAllocation } from './allocation.js';
import { createBuildAllocations, type Scope } from './build-allocations.js';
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
  KEYWORD_MODULE,
  parseKeywordBinding,
  renderBinding,
} from './modules.js';
import {
  type NativeCompilation,
  type NativeCompiler,
  NativeKeywordBuild,
  nativeResource,
} from './native-keywords.js';
import { type Options, validateOptions } from './options.js';
import {
  checkServedMaps,
  externalKeyword,
  mapHeader,
  rejectExternalPackages,
  rejectKeywordExternals,
  verifyExportMap,
} from './output-guards.js';
import { type ConfigureOutput, createOutputHooks } from './output-lifecycle.js';
import { type SetupPlugin, supportsFramework } from './registration.js';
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
import {
  ANALYSIS_VERSION,
  restoreCachedRoutes,
  WatchAnalysis,
} from './watch-analysis.js';

export type { Options } from './options.js';

const VITE_DEV_MODULE = /^\0~keywords-internal\//;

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
  let dependencies: (() => Promise<string[]>) | undefined;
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

  const { beginBuild, allocation, buildScope } = createBuildAllocations(
    options,
    nativeBuild,
    sharedRollup,
  );
  const routes =
    framework === 'bun' || nativeEngine ? virtualKeywords : undefined;

  const flagNativeFailure = (context: Scope, error: unknown): void => {
    if (!(error instanceof KeywordError)) return;
    const compilation = nativeBuild && buildScope(context);
    if (compilation) nativeBuild.block(compilation);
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
      beginBuild(this);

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
      if (nativeBuild && compilation) {
        const declarations = nativeBuild.finish(compilation);
        inventoryForBuild()?.replace(declarations);
      }
      await flushDeclarations();
      await writeMap(this);
    },
    rollup: {
      shouldTransformCachedModule(cached) {
        return restoreCachedRoutes(cached, virtualKeywords, isDev);
      },
      ...outputHooks,
      buildEnd: finishOutput,
    },
    rolldown: {
      ...outputHooks,
      buildEnd: finishOutput,
    },
    vite: {
      ...outputHooks,
      config(config) {
        const directory = resolve(config.root ?? process.cwd());
        let pending: Promise<string[]> | undefined;
        dependencies = () =>
          (pending ??= getKeywordifiedDependencies(directory).then(
            (packages) => [...new Set(packages.flatMap((pkg) => pkg.names))],
          ));
      },
      configEnvironment: {
        order: 'post',
        async handler(name, environment, { command }) {
          const server =
            (environment.consumer ??
              (name === 'client' ? 'client' : 'server')) === 'server';
          const external = environment.resolve?.external;
          if (Array.isArray(external)) rejectKeywordExternals(external);
          // Only the development optimizer and server externalization need
          // package metadata. Ordinary client builds resolve imports directly.
          if (!server && command === 'build') return;
          const packages = (await dependencies?.()) ?? [];
          if (server) rejectExternalPackages(external, packages);

          return {
            optimizeDeps: {
              exclude: [
                '~keywords',
                '~keywords/public',
                '~keywords/raw',
                ...packages,
              ],
            },
            ...(server && {
              resolve: { noExternal: packages },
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
    },
    rspack(compiler) {
      nativeBuild?.register(compiler, () => verifyNativeMap(compiler));
    },
    ...(!nativeBuild && {
      resolveId: {
        filter: {
          id: {
            include: routes
              ? [KEYWORD_MODULE, KEYWORD_VIRTUAL_ID]
              : KEYWORD_MODULE,
          },
        },
        async handler(id) {
          try {
            // Vite's dependency scan can resolve the source import before
            // transforms run. Only transformed bindings may actually load.
            if (framework === 'vite' && SOURCE_KEYWORD_MODULE.test(id))
              return UNRESOLVED_KEYWORD_MODULE;
            live?.ensureActive();
            if (routes && KEYWORD_VIRTUAL_ID.test(id)) {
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
            if (live) return live.developmentId(id);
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
                ? [
                    KEYWORD_VIRTUAL_ID,
                    VITE_DEV_MODULE,
                    UNRESOLVED_KEYWORD_MODULE,
                  ]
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
              return live.renderDevelopmentId(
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
    }),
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
            : {
                include: nativeBuild
                  ? [RUNTIME_SOURCE_ID, nativeResource]
                  : RUNTIME_SOURCE_ID,
                exclude: DECLARATION_SOURCE_ID,
              },
      },
      async handler(code, id) {
        const file = id.split('?')[0]!;
        try {
          const native = this.getNativeBuildContext?.();
          if (nativeBuild) {
            const resource = nativeResource.exec(id);
            if (resource) {
              const compilation = buildScope(this);
              if (!compilation) throw externalKeyword();
              return nativeBuild.render(compilation, resource[1]!);
            }
          }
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

          const transform = () => {
            if (aot && routes && TYPED_SOURCE_FILE.test(file))
              return transformAotSource(code, file, routes.single);
            if (development)
              return transformDevelopmentCode(code, file, templateBindings);

            return transformWithBindings(
              code,
              file,
              routes?.single,
              routes?.group,
              templateBindings,
            );
          };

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
          const immediate = serve || framework === 'bun';
          if (immediate) inventory?.update(inventoryId(id), keys);
          if (serve) inventory?.schedule(onError);
          if (!keys) return null;

          const transformed = { code: result?.code ?? code, map: result?.map };
          if (immediate) return transformed;

          return {
            ...transformed,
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
