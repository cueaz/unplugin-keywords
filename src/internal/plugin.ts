/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import type { UnpluginFactory } from 'unplugin';
import { KeywordAllocation, keywordMapHeader } from './allocation.js';
import { PLUGIN_NAME, VIRTUAL_MODULE_ID } from './constants.js';
import { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedDependencies } from './discovery.js';
import { isMissing, readText, verifyGeneratedFile, writeText } from './io.js';
import {
  type KeywordSet,
  mergeKeywords,
  type Namespace,
  namespaces,
  type ObjectPropertyGraph,
} from './model.js';
import {
  groupExportName,
  isKeywordModule,
  keywordGroupRoute,
  keywordRoute,
  parseKeywordBinding,
} from './modules.js';
import { type Options, validateOptions } from './options.js';
import {
  extractSourceKeywords,
  keywordCandidate,
  transformDevelopmentCode,
  transformWithBindings,
} from './transform.js';
import { keywordVirtualId, VirtualKeywords } from './virtual-keywords.js';

export type { Options } from './options.js';

const runtimeId = /^\0|\.(?:[cm]?[jt]s|[jt]sx)(?:$|\?)/;
const declarationId = /\.d\.[cm]?ts(?:$|\?)/;
const typedId = /\.(?:[cm]?ts|tsx)$/;
const nativeModule = /^~keywords(?:-internal)?(?:\/|$)/;
const nativeRequest = /^\0m\/v\d+$/;
const viteDevModule = /^\0~keywords-internal\//;
const mapHeader = Buffer.from(keywordMapHeader);

const isKeywordRequest = (id: string): boolean =>
  isKeywordModule(id) || nativeRequest.test(id);

const externalKeyword = (): KeywordError =>
  new KeywordError(
    'INVALID_MODULE',
    'An unresolved keyword import reached an application bundle. Check external settings and plugin order.',
  );

const rejectKeywordExternals = (external?: readonly string[]): void => {
  // These adapters skip resolveId for exact matches in their external list.
  if (external?.some((id) => !id.includes('*') && isKeywordModule(id))) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Keyword imports must be bundled. Remove keyword modules from the external list.',
    );
  }
};

interface NativeCompilation {
  errors: Error[];
  hooks: {
    finishModules: {
      tap(name: string, callback: (modules: Iterable<object>) => void): void;
    };
  };
}

interface NativeCompiler {
  context: string;
  outputPath: string;
  webpack: {
    ExternalModule: abstract new (...args: never[]) => { userRequest?: string };
    NoEmitOnErrorsPlugin: new () => { apply(compiler: NativeCompiler): void };
  };
  hooks: {
    thisCompilation: {
      tap(
        name: string,
        callback: (compilation: NativeCompilation) => void,
      ): void;
    };
  };
}

const guardNativeOutputs = (
  compiler: NativeCompiler,
  verifyMap: () => void,
): void => {
  const { ExternalModule, NoEmitOnErrorsPlugin } = compiler.webpack;
  new NoEmitOnErrorsPlugin().apply(compiler);
  compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
    verifyMap();
    compilation.hooks.finishModules.tap(PLUGIN_NAME, (modules) => {
      for (const module of modules) {
        if (
          module instanceof ExternalModule &&
          typeof module.userRequest === 'string' &&
          isKeywordRequest(module.userRequest)
        ) {
          compilation.errors.push(externalKeyword());
          return;
        }
      }
    });
  });
};

type OutputBundle = Record<
  string,
  {
    type: string;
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
    return realpathSync(file);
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
      (output.imports?.some(isKeywordModule) ||
        output.dynamicImports?.some(isKeywordModule))
    ) {
      throw externalKeyword();
    }
  }
};

type Scope = {
  environment?: { config?: { consumer?: string } };
  getModuleInfo?: (id: string) => unknown;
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
  inventory?: () => DeclarationInventory;
  onError?: (error: unknown) => void;
}

export const createKeywordPlugin = (
  options: Options,
  meta: Parameters<UnpluginFactory<Options, false>>[1],
  project: KeywordProject = { root: process.cwd() },
): ReturnType<UnpluginFactory<Options, false>> => {
  validateOptions(options);
  const { isDev, secret, exportMap = false } = options;
  let root = project.root;
  let serve = project.serve ?? false;
  const esbuildSources =
    meta.framework === 'esbuild' ? new Set<string>() : undefined;
  const virtualKeywords = new VirtualKeywords(esbuildSources ? '' : '\0');
  const usesOpaqueRequests =
    meta.framework === 'esbuild' ||
    meta.framework === 'bun' ||
    meta.framework === 'webpack' ||
    meta.framework === 'rspack';
  const toRequest = (id: string): string => (esbuildSources ? `\0${id}` : id);
  const fromRequest = (id: string): string =>
    esbuildSources ? id.slice(1) : id;
  const nativeBindingRoute = usesOpaqueRequests
    ? (namespace: Namespace, keyword: string) =>
        toRequest(
          virtualKeywords.resolve(keywordRoute(namespace, keyword), {
            namespace,
            keyword,
          }),
        )
    : undefined;
  const nativeGroupRoute = nativeBindingRoute
    ? (namespace: Namespace, keys: Iterable<string>, table = false) => {
        const ordered = [...keys];
        return toRequest(
          virtualKeywords.resolve(
            keywordGroupRoute(namespace, ordered, table),
            {
              namespace,
              keys: ordered,
              ...(table ? { table: true } : { numbered: true }),
            },
          ),
        );
      }
    : undefined;
  function restoreCachedRoutes(
    this: Scope,
    {
      id,
      resolvedSources,
      meta: cached,
    }: {
      id: string;
      resolvedSources: Record<
        string,
        { id: string; external: boolean | string }
      >;
      meta: Record<string, unknown>;
    },
  ): true | null {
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
    const graph = cached.keywordObjectGraph as
      | ObjectPropertyGraph
      | null
      | undefined;
    if (graph) allocation(this).setObjectChecks(id, graph);
    return null;
  }
  const buildScope = (context: Scope): object | undefined => {
    const native = context.getNativeBuildContext?.();
    return (
      native?.compilation ??
      native?.build ??
      context.environment ??
      // Rollup shares this function between the input and output contexts.
      (meta.framework === 'rollup' ? context.getModuleInfo : undefined)
    );
  };
  const scopes = new WeakMap<object, KeywordAllocation>();
  // Rollup and Rolldown can supply different hook contexts for the same build.
  const createAllocation = () => new KeywordAllocation(secret, isDev);
  let allocationForBuild = createAllocation();
  const allocation = (context: Scope): KeywordAllocation => {
    const scope = buildScope(context);
    if (!scope) return allocationForBuild;
    let current = scopes.get(scope);
    if (!current) {
      current = createAllocation();
      scopes.set(scope, current);
    }
    return current;
  };
  // rules_js sets this for js_binary tools. keyword_ts_project produces
  // declarations as target outputs, so the bundle action owns no type files.
  const managedByBazel = Boolean(process.env.JS_BINARY__TARGET);
  let fallbackInventory: DeclarationInventory | undefined;
  const inventoryForBuild = (): DeclarationInventory | undefined => {
    if (managedByBazel) return;
    if (project.inventory) return project.inventory();
    fallbackInventory ??= new DeclarationInventory(() =>
      join(root, 'node_modules', VIRTUAL_MODULE_ID),
    );
    return fallbackInventory;
  };
  let onError =
    project.onError ??
    ((error: unknown): void => {
      console.warn(error);
    });
  const flushDeclarations = async (
    error?: unknown,
    ids?: Iterable<string>,
  ): Promise<void> => {
    const inventory = inventoryForBuild();
    if (error || !inventory) return;
    if (ids && !serve) inventory.retain(ids);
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
  const outputHooks = {
    generateBundle: {
      order: 'post' as const,
      async handler(
        this: Scope,
        options: OutputPaths,
        bundle: OutputBundle,
        isWrite: boolean,
      ) {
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
      inventory.update(id, {
        local: new Set(keys.local),
        public: new Set(keys.public),
        raw: new Set(keys.raw),
      });
  };
  return {
    // These hosts can include the unplugin name in their emitted namespace.
    name:
      !isDev && (meta.framework === 'esbuild' || meta.framework === 'bun')
        ? 'virtual-modules'
        : PLUGIN_NAME,
    enforce: 'post',
    buildStart() {
      if (esbuildSources) {
        esbuildSources.clear();
        virtualKeywords.clear();
      }
      const scope = buildScope(this);
      if (scope) scopes.set(scope, createAllocation());
      else allocationForBuild = createAllocation();
      const native = this.getNativeBuildContext?.();
      if (native?.framework === 'webpack' || native?.framework === 'rspack') {
        root = resolve(native.compiler.context);
      } else if (
        native?.framework === 'esbuild' &&
        native.build.initialOptions.absWorkingDir
      ) {
        root = resolve(native.build.initialOptions.absWorkingDir);
      } else if (native?.framework === 'bun' && native.build.config.root) {
        root = resolve(native.build.config.root);
      }
    },
    async buildEnd(error?: unknown) {
      if (esbuildSources || meta.framework === 'bun' || error) return;
      await flushDeclarations();
      await writeMap(this);
    },
    rollup: {
      moduleParsed: rememberParsed,
      shouldTransformCachedModule: restoreCachedRoutes,
      ...outputHooks,
      buildEnd(error) {
        return flushDeclarations(error, this.getModuleIds());
      },
    },
    rolldown: {
      moduleParsed: rememberParsed,
      ...outputHooks,
      buildEnd(error) {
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
        const dependencies = [
          ...new Set(
            (
              await getKeywordifiedDependencies(
                resolve(config.root ?? process.cwd()),
              )
            ).flatMap((pkg) => pkg.names),
          ),
        ];
        const serverConfig = (external?: true | string[]) => {
          if (
            dependencies.length &&
            (external === true ||
              external?.some((entry) =>
                dependencies.some(
                  (name) => entry === name || entry.startsWith(`${name}/`),
                ),
              ))
          ) {
            throw new KeywordError(
              'INVALID_OPTIONS',
              'Keywordified dependencies must pass through the application bundler. Remove them from server externals.',
            );
          }
          return { noExternal: dependencies };
        };
        return {
          optimizeDeps: {
            exclude: [
              '~keywords',
              '~keywords/public',
              '~keywords/raw',
              ...dependencies,
            ],
          },
          ssr: serverConfig(config.ssr?.external),
          environments: Object.fromEntries(
            Object.entries(config.environments ?? {}).map(
              ([name, environment]) => [
                name,
                {
                  optimizeDeps: { exclude: dependencies },
                  ...(environment.consumer === 'server'
                    ? { resolve: serverConfig(environment.resolve?.external) }
                    : {}),
                },
              ],
            ),
          ),
        };
      },
      configResolved(config) {
        root = resolve(config.root);
        serve = config.command === 'serve';
        if (config.publicDir && config.build.copyPublicDir)
          verifyMap(mapPath(), { dir: config.publicDir });
        onError = (error) => config.logger.error(String(error));
      },
      buildEnd(error) {
        return flushDeclarations(error);
      },
    },
    esbuild: {
      config({ external }) {
        rejectKeywordExternals(external);
      },
      setup(build) {
        const { absWorkingDir, outfile, outdir } = build.initialOptions;
        const projectRoot = resolve(absWorkingDir ?? root);
        verifyMap(mapPath(projectRoot), {
          file: outfile && resolve(projectRoot, outfile),
          dir: outdir && resolve(projectRoot, outdir),
        });
        build.onEnd(async (result: { errors: readonly unknown[] }) => {
          if (result.errors.length) return;
          await flushDeclarations(undefined, esbuildSources);
          await writeMap({
            getNativeBuildContext: () => ({ framework: 'esbuild', build }),
          });
        });
      },
    },
    bun: {
      setup(build) {
        rejectKeywordExternals(build.config.external);
        verifyMap(mapPath(resolve(build.config.root ?? root)), {
          dir: build.config.outdir,
        });
        build.onEnd(async (result: { success: boolean }) => {
          if (!result.success) return;
          await flushDeclarations();
          await writeMap({
            getNativeBuildContext: () => ({ framework: 'bun', build }),
          });
        });
      },
    },
    webpack(compiler) {
      guardNativeOutputs(compiler, () => verifyNativeMap(compiler));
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
      guardNativeOutputs(compiler, () => verifyNativeMap(compiler));
    },
    resolveId: {
      filter: {
        id: {
          include: nativeBindingRoute
            ? [nativeModule, nativeRequest]
            : nativeModule,
        },
      },
      handler(id) {
        try {
          if (nativeBindingRoute && nativeRequest.test(id)) {
            const resolved = fromRequest(id);
            if (virtualKeywords.get(resolved)) return resolved;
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
            meta.framework === 'vite'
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
          const native = this.getNativeBuildContext?.();
          if (
            native?.framework === 'webpack' ||
            native?.framework === 'rspack'
          ) {
            native.loaderContext?.cacheable(false);
          }
          const values = allocation(this);
          if ('keyword' in route) {
            return `export default ${JSON.stringify(values.value(route.namespace, route.keyword))};\n`;
          }
          if (route.table)
            return `export default [${route.keys.map((key) => JSON.stringify(values.value(route.namespace, key))).join(',')}];\n`;
          if (route.numbered)
            return route.keys
              .map(
                (key, index) =>
                  `export const ${groupExportName(index)} = ${JSON.stringify(values.value(route.namespace, key))};\n`,
              )
              .join('');
          return (
            route.keys
              .map(
                (key, index) =>
                  `const v${index} = ${JSON.stringify(values.value(route.namespace, key))};\nexport { v${index} as ${JSON.stringify(key)} };\n`,
              )
              .join('') || 'export {};\n'
          );
        } catch (error) {
          // unplugin discards esbuild's collected diagnostics when load returns null.
          if (meta.framework === 'esbuild') throw error;
          this.error(String(error));
          return null;
        }
      },
    },
    transform: {
      filter: { id: { include: runtimeId, exclude: declarationId } },
      async handler(code, id) {
        const file = id.split('?')[0]!;
        try {
          const development = serve || isDev;
          const result = development
            ? transformDevelopmentCode(code, file)
            : transformWithBindings(
                code,
                file,
                nativeBindingRoute,
                nativeGroupRoute,
              );
          if (result?.objectChecks || serve)
            allocation(this).setObjectChecks(id, result?.objectChecks);
          const inventory = inventoryForBuild();
          let keys = result?.keywords;
          if (
            inventory &&
            meta.framework === 'vite' &&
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
          if (keys) esbuildSources?.add(id);
          inventory?.update(id, keys);
          if (serve) inventory?.schedule(onError);
          if (!result && !keys) return null;
          const native = this.getNativeBuildContext?.();
          if (
            native?.framework === 'esbuild' &&
            !native.build.initialOptions.bundle
          ) {
            throw new KeywordError(
              'INVALID_OPTIONS',
              'Keyword imports require esbuild to use bundle: true.',
            );
          }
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
                  keywordObjectGraph: result?.objectChecks ?? null,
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
      if (serve) allocation(this).removeObjectChecks(id);
      if (event === 'delete') {
        const inventory = inventoryForBuild();
        inventory?.removeFile(id);
        if (serve) inventory?.schedule(onError);
      }
    },
  };
};

export const unpluginFactory: UnpluginFactory<Options, false> =
  createKeywordPlugin;
