/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { SourceMap, type SourceMapPayload } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UnpluginFactory } from 'unplugin';
import { KeywordAllocation } from './allocation.js';
import { setupBunKeywords } from './bun-keywords.js';
import {
  extractComponentKeywords,
  inspectVueComponent,
} from './component-keywords.js';
import { PLUGIN_NAME, VIRTUAL_MODULE_ID } from './constants.js';
import { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedDependencies } from './discovery.js';
import {
  checkForwardedProperties,
  type Forwarded,
  type ForwardedModule,
} from './forwarded-properties.js';
import { isMissing, readText, writeText } from './io.js';
import { LateKeywords } from './late-keywords.js';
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
  extractSourceKeywords,
  keywordCandidate,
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

export type { Options } from './options.js';

const ANALYSIS_VERSION = 2;
const NATIVE_MODULE = /^~keywords(?:-internal)?(?:\/|$)/;
const VITE_DEV_MODULE = /^\0~keywords-internal\//;

type Scope = {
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
        loaderContext?: { _module?: NativeModuleMetadata } | undefined;
      })
    | undefined;
};

const originalObjectChecks = (
  graph: ObjectPropertyGraph,
  context: Scope,
): ObjectPropertyGraph => {
  try {
    const payload = context.getCombinedSourcemap?.();
    if (!payload?.mappings) return graph;
    const map = new SourceMap(payload);
    return {
      ...graph,
      objects: graph.objects.map((object) => {
        if (object.line === undefined) return object;
        const entry = map.findEntry(object.line - 1, object.column ?? 0);
        if (!('originalSource' in entry) || !entry.originalSource)
          return object;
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
  } catch {
    // A bad map from another transform must not hide a collision diagnostic.
    return graph;
  }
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
    const keys = emptyKeywords();
    const forwarded = new Map<string, Forwarded>();
    for (const id of ids) {
      const route = virtualKeywords.get(id);
      if (route) addBinding(keys, route);
      const info = context.getModuleInfo?.(id) as
        | {
            meta?: {
              keywordForwarded?: Forwarded;
              keywordObjectGraph?: ObjectPropertyGraph | null;
            };
          }
        | undefined;
      if (info?.meta?.keywordForwarded?.length)
        forwarded.set(id, info.meta.keywordForwarded);
      const graph = info?.meta?.keywordObjectGraph;
      if (graph) plan.setObjectChecks(id, graph);
    }
    if (forwarded.size)
      await checkForwardedProperties(
        plan,
        forwarded,
        (id) => context.getModuleInfo?.(id) as ForwardedModule | null,
        async (source, id) => (await context.resolve?.(source, id))?.id,
      );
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
      const native = (this as Scope).getNativeBuildContext?.();
      const compilation = native?.compilation as
        | { errors?: readonly unknown[] }
        | undefined;
      if (compilation?.errors?.length) return;
      await flushDeclarations();
      await writeMap(this);
    },
    rollup: {
      moduleParsed: rememberParsed,
      shouldTransformCachedModule: restoreCachedRoutes,
      ...outputHooks,
      async buildEnd(error) {
        if (!error) await completeOutput(this, this.getModuleIds());
        return flushDeclarations(error, this.getModuleIds());
      },
    },
    rolldown: {
      moduleParsed: rememberParsed,
      ...outputHooks,
      async buildEnd(error) {
        if (!error) await completeOutput(this, this.getModuleIds());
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
      async buildEnd(error) {
        if (!error) await completeOutput(this, this.getModuleIds());
        return flushDeclarations(error, this.getModuleIds());
      },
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
          let aot = false;
          if (framework === 'bun') {
            const build = (this as Scope).getNativeBuildContext?.()?.build;
            if (build) aot = bunConfigurations.get(build)?.() ?? false;
          }
          const inventory = inventoryForBuild();
          const component = COMPONENT_FILE.test(file) && !file.endsWith('.mdx');
          const vueTemplate = VUE_TEMPLATE_REQUEST.test(id);
          const template = vueTemplate
            ? ((this as Scope).getModuleInfo?.(id) as
                | { meta?: { keywordVueOwner?: string } }
                | undefined)
            : undefined;
          const owner = template?.meta?.keywordVueOwner;
          const vue =
            framework === 'vite' &&
            (owner !== undefined || file.endsWith('.vue'));
          const authoredFile = owner ?? file;
          if (owner) this.addWatchFile(owner);
          const original =
            framework === 'vite' &&
            isAbsolute(authoredFile) &&
            (vue ||
              (id === file &&
                ((inventory && (component || TYPED_SOURCE_FILE.test(file))) ||
                  (file.endsWith('.astro') && keywordCandidate.test(code)))))
              ? await readText(authoredFile, {
                  skipUnmarkedLargeSource: true,
                }).catch((error: unknown) => {
                  if (isMissing(error)) return undefined;
                  throw error;
                })
              : undefined;
          const source =
            original !== undefined &&
            original !== code &&
            keywordCandidate.test(original)
              ? original
              : undefined;
          const vueSource =
            vue && source !== undefined
              ? await inspectVueComponent(authoredFile, source, root)
              : undefined;
          const templateBindings = vueSource?.bindings.size
            ? { bindings: vueSource.bindings, separateModule: vueTemplate }
            : undefined;
          const development = serve || isDev;
          const result =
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
          else if (nativeBuild) {
            // Build metadata follows the host's module cache and compilation graph.
            const metadata = (this as Scope).getNativeBuildContext?.()
              ?.loaderContext?._module?.buildInfo;
            if (metadata) {
              if (result?.forwarded.length)
                metadata.keywordForwarded = result.forwarded;
              else delete metadata.keywordForwarded;
              if (objectChecks) metadata.keywordObjectGraph = objectChecks;
              else delete metadata.keywordObjectGraph;
            }
          } else if (!outputEngine || serve)
            allocation(this).setObjectChecks(id, objectChecks);
          let keys = result?.keywords;
          if (id === file && source !== undefined) {
            // The framework may erase type-only uses in the file it compiled.
            const authored =
              vueSource?.keys ??
              (component
                ? await extractComponentKeywords(file, source, 'compiled', root)
                : await extractSourceKeywords(source, file));
            if (inventory)
              keys = keys ? mergeKeywords([keys, authored]) : authored;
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
                  keywordAnalysisVersion: ANALYSIS_VERSION,
                  keywordForwarded: result?.forwarded,
                  keywordDevelopment: development,
                  keywordObjectGraph: objectChecks ?? null,
                  keywordInventory: Object.fromEntries(
                    namespaces.map((ns) => [ns, [...keys[ns]]]),
                  ),
                }
              : {},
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
