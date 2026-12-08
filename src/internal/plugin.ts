/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { isAbsolute, join, resolve } from 'node:path';
import type { OutputOptions } from 'rollup';
import type { UnpluginFactory } from 'unplugin';
import { KeywordAllocation } from './allocation.js';
import { PLUGIN_NAME, VIRTUAL_MODULE_ID } from './constants.js';
import { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedDependencies } from './discovery.js';
import { isMissing, readText, writeText } from './io.js';
import { type KeywordSet, mergeKeywords, namespaces } from './model.js';
import { isKeywordModule, parseKeywordModule } from './modules.js';
import type { Options } from './options.js';
import {
  extractSourceKeywords,
  keywordCandidate,
  transformCode,
} from './transform.js';
import { keywordVirtualId, VirtualKeywords } from './virtual-keywords.js';

export type { Options } from './options.js';

const runtimeId = /^\0|\.(?:[cm]?[jt]s|[jt]sx|svelte)(?:$|\?)/;
const declarationId = /\.d\.[cm]?ts(?:$|\?)/;
const typedId = /\.(?:[cm]?ts|tsx|svelte)$/;
const nativeModule = /^~keywords(?:-internal)?(?:\/|$)/;
const viteDevModule = /^\0~keywords-internal\//;

const privateModuleId = (id: string | null): boolean =>
  id !== null && keywordVirtualId.test(id);

const verifyOutput = (
  _: unknown,
  bundle: Record<
    string,
    {
      type: string;
      imports?: string[];
      dynamicImports?: string[];
    }
  >,
): void => {
  for (const output of Object.values(bundle)) {
    if (
      output.type === 'chunk' &&
      (output.imports?.some(isKeywordModule) ||
        output.dynamicImports?.some(isKeywordModule))
    ) {
      throw new KeywordError(
        'INVALID_MODULE',
        'An unresolved keyword import reached an application bundle. Check external settings and plugin order.',
      );
    }
  }
};

const privateRollupFileNames = (
  options: OutputOptions,
): OutputOptions | null => {
  if (!options.preserveModules) return null;
  const pattern = options.entryFileNames ?? '[name].js';
  return {
    ...options,
    entryFileNames: (chunk) =>
      privateModuleId(chunk.facadeModuleId)
        ? '_keyword/[hash].js'
        : typeof pattern === 'function'
          ? pattern(chunk)
          : pattern,
  };
};

type Scope = {
  meta?: object;
  environment?: object;
  getNativeBuildContext?:
    | (() => {
        framework: string;
        compilation?: object | undefined;
        build?: object | undefined;
      })
    | undefined;
};

const buildScope = (context: Scope): object | undefined => {
  const native = context.getNativeBuildContext?.();
  return (
    native?.compilation ?? native?.build ?? context.environment ?? context.meta
  );
};

export const unpluginFactory: UnpluginFactory<Options, false> = (
  { isDev, secret, exportMap = false },
  meta,
) => {
  let root = process.cwd();
  let serve = false;
  const esbuildSources =
    meta.framework === 'esbuild' ? new Set<string>() : undefined;
  const virtualKeywords = new VirtualKeywords(esbuildSources ? '' : '\0');
  const restoreCachedRoutes = ({
    resolvedSources,
  }: {
    resolvedSources: Record<string, { id: string; external: boolean | string }>;
  }): true | null => {
    for (const [specifier, { id, external }] of Object.entries(
      resolvedSources,
    )) {
      if (
        !external &&
        nativeModule.test(specifier) &&
        !virtualKeywords.restore(specifier, id)
      ) {
        return true;
      }
    }
    return null;
  };
  const scopes = new WeakMap<object, KeywordAllocation>();
  let fallback = new KeywordAllocation(secret, isDev);
  const allocation = (context: Scope): KeywordAllocation => {
    const scope = buildScope(context);
    if (!scope) return fallback;
    let current = scopes.get(scope);
    if (!current) {
      current = new KeywordAllocation(secret, isDev);
      scopes.set(scope, current);
    }
    return current;
  };
  const inventory = new DeclarationInventory(() =>
    join(root, 'node_modules', VIRTUAL_MODULE_ID),
  );
  let onError = (error: unknown): void => {
    console.warn(error);
  };
  const finish = async (
    context: Scope,
    error?: unknown,
    ids?: Iterable<string>,
  ): Promise<void> => {
    if (error) return;
    if (ids && !serve) inventory.retain(ids);
    await inventory.flush();
    if (exportMap && !serve) {
      const file = typeof exportMap === 'string' ? exportMap : 'keywords.json';
      await writeText(resolve(root, file), allocation(context).serialize());
    }
  };
  const rememberParsed = ({
    id,
    meta: data,
  }: {
    id: string;
    meta: Record<string, unknown>;
  }): void => {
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
    name: PLUGIN_NAME,
    enforce: 'post',
    buildStart() {
      if (esbuildSources) {
        esbuildSources.clear();
        virtualKeywords.clear();
      }
      const scope = buildScope(this);
      if (scope) scopes.set(scope, new KeywordAllocation(secret, isDev));
      else fallback = new KeywordAllocation(secret, isDev);
      const native = this.getNativeBuildContext?.();
      if (native?.framework === 'webpack' || native?.framework === 'rspack') {
        root = resolve(native.compiler.context);
      } else if (
        native?.framework === 'esbuild' &&
        native.build.initialOptions.absWorkingDir
      ) {
        root = resolve(native.build.initialOptions.absWorkingDir);
      }
    },
    buildEnd(error?: unknown) {
      if (meta.framework === 'esbuild') return;
      return finish(this, error);
    },
    rollup: {
      moduleParsed: rememberParsed,
      shouldTransformCachedModule: restoreCachedRoutes,
      outputOptions: privateRollupFileNames,
      generateBundle: verifyOutput,
      buildEnd(error) {
        return finish(this, error, this.getModuleIds());
      },
    },
    rolldown: {
      moduleParsed: rememberParsed,
      generateBundle: verifyOutput,
      buildEnd(error) {
        return finish(this, error, this.getModuleIds());
      },
    },
    vite: {
      moduleParsed: rememberParsed,
      shouldTransformCachedModule({ meta }) {
        return !serve && meta.keywordInventory ? true : null;
      },
      generateBundle: verifyOutput,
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
        onError = (error) => config.logger.error(String(error));
      },
      buildEnd(error) {
        return finish(this, error);
      },
    },
    esbuild: {
      config({ external }) {
        // unplugin skips resolveId for exact matches in esbuild's external list.
        if (external?.some((id) => !id.includes('*') && isKeywordModule(id))) {
          throw new KeywordError(
            'INVALID_OPTIONS',
            'Keyword imports must be bundled. Remove keyword modules from the esbuild external list.',
          );
        }
      },
      setup(build) {
        build.onEnd(async (result: { errors: readonly unknown[] }) => {
          if (result.errors.length) return;
          await finish(
            { getNativeBuildContext: () => ({ framework: 'esbuild', build }) },
            undefined,
            esbuildSources,
          );
        });
      },
    },
    webpack(compiler) {
      new compiler.webpack.NoEmitOnErrorsPlugin().apply(compiler);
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
            if (!isKeywordModule(request.request)) return;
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
      new compiler.webpack.NoEmitOnErrorsPlugin().apply(compiler);
    },
    resolveId: {
      filter: { id: { include: nativeModule } },
      handler(id) {
        try {
          const route = parseKeywordModule(id);
          if (route?.keyword === undefined) {
            throw new KeywordError(
              'INVALID_MODULE',
              'Keyword imports require a static source binding.',
            );
          }
          // Vite's dev runner can reuse transformed modules across processes.
          if (serve) return `\0${id}`;
          // Bundlers may derive generated names and comments from the resolved ID.
          return virtualKeywords.resolve(id, route.namespace, route.keyword);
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
              ? parseKeywordModule(id.slice(1))
              : virtualKeywords.get(id);
          if (route?.keyword === undefined) {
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
          return (
            'export default ' +
            JSON.stringify(
              allocation(this).value(route.namespace, route.keyword),
            ) +
            ';\n'
          );
        } catch (error) {
          this.error(String(error));
          return null;
        }
      },
    },
    transform: {
      filter: { id: { include: runtimeId, exclude: declarationId } },
      async handler(code, id) {
        esbuildSources?.add(id);
        const file = id.split('?')[0]!;
        try {
          const result = transformCode(code, file);
          let keys = result?.keywords;
          if (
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
              const original = await extractSourceKeywords(
                source,
                file,
                false,
                false,
              );
              keys = keys ? mergeKeywords([keys, original]) : original;
            }
          }
          inventory.update(id, keys);
          if (serve) inventory.schedule(onError);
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
      if (event === 'delete') {
        inventory.removeFile(id);
        if (serve) inventory.schedule(onError);
      }
    },
  };
};
