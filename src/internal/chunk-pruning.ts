/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { posix } from 'node:path';

import { parseSync, types as t } from '@babel/core';
import type {
  OutputBundle as RolldownBundle,
  OutputChunk as RolldownChunk,
} from 'rolldown';
import type { OutputBundle, OutputChunk } from 'rollup';

import { bundleParserOptions } from './transform.js';

export type GeneratedBundle = OutputBundle | RolldownBundle;
type FileDependencies = ReadonlyMap<string, ReadonlySet<string>>;

export interface OutputResources {
  links: FileDependencies;
  entryAssets: ReadonlySet<string>;
  workerAssets?: ReadonlySet<string>;
  workerScripts?: ReadonlySet<string>;
}

export interface OutputPruner {
  project(output: object, bundle: GeneratedBundle): boolean;
  prune(
    output: object,
    bundle: GeneratedBundle,
    resources?: OutputResources,
    inventories?: ReadonlySet<string>,
  ): ReadonlySet<string> | undefined;
}

type GeneratedChunk = OutputChunk | RolldownChunk;

const chunksOf = (bundle: GeneratedBundle): GeneratedChunk[] =>
  Object.values<GeneratedBundle[string]>(bundle).filter(
    (chunk) => chunk.type === 'chunk',
  );

export const literalSpecifier = (source: t.Node): string | undefined => {
  if (t.isStringLiteral(source)) return source.value;
  if (t.isTemplateLiteral(source) && source.expressions.length === 0)
    return source.quasis[0]?.value.cooked ?? undefined;
  return undefined;
};

const PORTABLE_FILE_NAME = /^[\w.~-]+$/;

const decodePathCharacters = (value: string): string =>
  value.replace(/%([\da-f]{2})/gi, (encoded, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return PORTABLE_FILE_NAME.test(character) ? character : encoded;
  });

const remainingImports = (
  code: string,
  worker = false,
): Set<string> | undefined => {
  try {
    const ast = parseSync(code, {
      babelrc: false,
      configFile: false,
      sourceType: 'module',
      parserOpts: bundleParserOptions,
    });
    if (!ast) return undefined;
    const imports = new Set<string>();
    const dynamic = t.traverseFast(ast, (node) => {
      let argumentsToLoad: readonly t.Node[];
      if (t.isImportExpression(node)) argumentsToLoad = [node.source];
      else if (
        worker &&
        (t.isCallExpression(node) || t.isOptionalCallExpression(node))
      ) {
        const callee = node.callee;
        if (
          !t.isIdentifier(callee, { name: 'importScripts' }) &&
          !(
            (t.isMemberExpression(callee) ||
              t.isOptionalMemberExpression(callee)) &&
            (callee.computed
              ? literalSpecifier(callee.property) === 'importScripts'
              : t.isIdentifier(callee.property, { name: 'importScripts' }))
          )
        )
          return;
        argumentsToLoad = node.arguments;
      } else return;
      for (const argument of argumentsToLoad) {
        const specifier = literalSpecifier(argument);
        if (specifier === undefined) return t.traverseFast.stop;
        const path = specifier.split(/[?#]/, 1)[0]!;
        imports.add(decodePathCharacters(posix.basename(path)));
      }
      return undefined;
    });
    return dynamic ? undefined : imports;
  } catch {
    // Later output plugins may use a syntax this parser cannot inspect.
    return undefined;
  }
};

const identifyDiscardedImports = (
  chunks: readonly GeneratedChunk[],
  proven: FileDependencies,
): Map<string, ReadonlySet<string>> => {
  const finalNames = new Map(
    chunks.map((chunk) => [chunk.preliminaryFileName, chunk.fileName]),
  );
  const droppedImports = new Map<string, ReadonlySet<string>>();
  for (const chunk of chunks) {
    const before = proven.get(chunk.preliminaryFileName);
    if (!before?.size) continue;
    const remaining = remainingImports(chunk.code);
    if (!remaining) continue;
    const remove = new Set<string>();
    for (const beforeName of before) {
      const file = finalNames.get(beforeName);
      if (
        file &&
        chunk.dynamicImports.includes(file) &&
        !remaining.has(posix.basename(file))
      )
        remove.add(file);
    }
    if (remove.size) droppedImports.set(chunk.fileName, remove);
  }
  return droppedImports;
};

const applyDiscardedImports = (
  chunks: readonly GeneratedChunk[],
  droppedImports: FileDependencies,
): void => {
  for (const chunk of chunks) {
    const dropped = droppedImports.get(chunk.fileName);
    if (dropped)
      chunk.dynamicImports = chunk.dynamicImports.filter(
        (file) => !dropped.has(file),
      );
  }
};

// Some hosts derive CSS and other outputs from dynamicImports before building
// their manifests. Publish proven edge removals before those hooks consume it.
export const projectKeywordImports = (
  bundle: GeneratedBundle,
  proven: FileDependencies,
): FileDependencies => {
  const chunks = chunksOf(bundle);
  const dropped = identifyDiscardedImports(chunks, proven);
  applyDiscardedImports(chunks, dropped);
  return dropped;
};

export const reconcileKeywordImports = (
  bundle: GeneratedBundle,
  proven: FileDependencies,
  projected?: FileDependencies,
  resources?: OutputResources,
  inventories?: ReadonlySet<string>,
): ReadonlySet<string> | undefined => {
  const chunks = chunksOf(bundle);
  const dropped = identifyDiscardedImports(chunks, proven);
  const parsedImports = new Map<string, Set<string> | undefined>();
  if (projected) {
    for (const [file, targets] of projected) {
      const chunk = bundle[file];
      if (chunk?.type !== 'chunk') {
        dropped.set(file, targets);
        continue;
      }
      const remaining = remainingImports(chunk.code);
      parsedImports.set(file, remaining);
      const discarded = new Set(dropped.get(file));
      const restored = new Set(chunk.dynamicImports);
      for (const target of targets) {
        if (
          bundle[target] &&
          (!remaining || remaining.has(posix.basename(target)))
        )
          restored.add(target);
        else discarded.add(target);
      }
      if (restored.size !== chunk.dynamicImports.length)
        chunk.dynamicImports = [...restored];
      if (discarded.size) dropped.set(file, discarded);
    }
  }
  if (!dropped.size) return;
  const discarded = new Set<string>();
  for (const targets of dropped.values())
    for (const file of targets) discarded.add(file);
  applyDiscardedImports(chunks, dropped);
  return removeDiscardedChunks(
    bundle,
    chunks,
    discarded,
    parsedImports,
    resources,
    inventories,
  );
};

const dependencies = (chunk: GeneratedChunk): string[] => [
  ...chunk.imports,
  ...chunk.dynamicImports,
  ...('implicitlyLoadedBefore' in chunk ? chunk.implicitlyLoadedBefore : []),
  ...('referencedFiles' in chunk ? chunk.referencedFiles : []),
];

const reachable = (
  roots: Iterable<string>,
  direct: (file: string) => readonly string[],
): Set<string> => {
  const seen = new Set(roots);
  for (const file of seen) for (const link of direct(file)) seen.add(link);
  return seen;
};

// File references emitted by another plugin may appear in JavaScript, HTML,
// or a manifest without being represented by Rollup's module graph.
interface FileNamePrefix {
  children: Map<string, FileNamePrefix>;
  files?: string[];
  fallback?: FileNamePrefix;
  match?: FileNamePrefix;
}

function* referenceText(source: string | Uint8Array): Generator<string> {
  if (typeof source === 'string') {
    yield source.includes('%') ? decodePathCharacters(source) : source;
    return;
  }
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const blockSize = 64 * 1024;
  let tail = '';
  for (let offset = 0; offset < source.length; offset += blockSize) {
    const text =
      tail +
      decoder.decode(source.subarray(offset, offset + blockSize), {
        stream: true,
      });
    // Keep a percent escape intact across decoded chunks.
    const pending = text.at(-1) === '%' ? 1 : text.at(-2) === '%' ? 2 : 0;
    tail = pending ? text.slice(-pending) : '';
    yield decodePathCharacters(pending ? text.slice(0, -pending) : text);
  }
  yield decodePathCharacters(tail + decoder.decode());
}

export const fileReferences = (files: Iterable<string>) => {
  const root: FileNamePrefix = { children: new Map() };
  for (const file of files) {
    let prefix = root;
    const name = posix.basename(file);
    if (!name) continue;
    for (let index = 0; index < name.length; index++) {
      const character = name[index]!;
      let child = prefix.children.get(character);
      if (!child) {
        child = { children: new Map() };
        prefix.children.set(character, child);
      }
      prefix = child;
    }
    prefix.files ??= [];
    prefix.files.push(file);
  }

  // When a branch fails, resume at the longest suffix that is also a prefix.
  const queue = [...root.children.values()];
  for (const node of queue) node.fallback = root;
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index]!;
    for (const [character, child] of node.children) {
      let fallback = node.fallback!;
      while (fallback !== root && !fallback.children.has(character))
        fallback = fallback.fallback!;
      child.fallback = fallback.children.get(character) ?? root;
      const match = child.fallback.files
        ? child.fallback
        : child.fallback.match;
      if (match) child.match = match;
      queue.push(child);
    }
  }

  return function* (source: string | Uint8Array) {
    const seen = new Set<FileNamePrefix>();
    let prefix = root;
    for (const text of referenceText(source)) {
      for (let index = 0; index < text.length; index++) {
        const character = text[index]!;
        const previous = prefix;
        let child = prefix.children.get(character);
        while (prefix !== root && !child) {
          prefix = prefix.fallback!;
          child = prefix.children.get(character);
        }
        prefix = child ?? root;
        let match = prefix.files ? prefix : prefix.match;
        while (match && !seen.has(match)) {
          seen.add(match);
          yield* match.files!;
          match = match.match;
        }
        // Once a repeated character returns to the same state it cannot
        // discover any additional filenames until the character changes.
        if (prefix === previous) while (text[index + 1] === character) index++;
      }
    }
  };
};

const removeDiscardedChunks = (
  bundle: GeneratedBundle,
  chunks: readonly GeneratedChunk[],
  discarded: ReadonlySet<string>,
  parsedImports: ReadonlyMap<string, Set<string> | undefined>,
  resources?: OutputResources,
  inventories?: ReadonlySet<string>,
): Set<string> => {
  const removed = new Set<string>();

  const links = (file: string): string[] => {
    const item = bundle[file];
    return [
      ...(item?.type === 'chunk' ? dependencies(item) : []),
      ...(resources?.links.get(file) ?? []),
    ];
  };

  const candidates = reachable(discarded, links);
  const prunable = new Set<string>();
  const roots = new Set(resources?.entryAssets);
  const allMaps = new Set<string>();
  for (const chunk of chunks) {
    if (chunk.sourcemapFileName) allMaps.add(chunk.sourcemapFileName);
    if (
      candidates.has(chunk.fileName) &&
      !chunk.isEntry &&
      !('isImplicitEntry' in chunk && chunk.isImplicitEntry) &&
      // Custom names with URL-escaped characters can be referenced by plugins.
      PORTABLE_FILE_NAME.test(posix.basename(chunk.fileName)) &&
      chunk.preliminaryFileName !== chunk.fileName
    )
      prunable.add(chunk.fileName);
    else roots.add(chunk.fileName);
  }
  for (const item of Object.values(bundle)) {
    if (
      item.type !== 'asset' ||
      allMaps.has(item.fileName) ||
      inventories?.has(item.fileName)
    )
      continue;
    if (
      candidates.has(item.fileName) &&
      ((item.names.length === 1 && item.originalFileNames.length === 1) ||
        resources?.workerAssets?.has(item.fileName)) &&
      PORTABLE_FILE_NAME.test(posix.basename(item.fileName))
    )
      prunable.add(item.fileName);
    else roots.add(item.fileName);
  }
  if (!prunable.size) return removed;
  const references = fileReferences(prunable);
  const live = reachable(roots, (file) => {
    const item = bundle[file];
    if (!item) return links(file);
    const source = item.type === 'chunk' ? item.code : item.source;
    const worker = resources?.workerScripts?.has(file);
    if (item.type === 'chunk' || worker) {
      const text =
        typeof source === 'string'
          ? source
          : new TextDecoder('utf-8', { ignoreBOM: true }).decode(source);
      if (
        /\bimport\s*(?:\(|\/)/.test(text) ||
        (worker && text.includes('importScripts'))
      ) {
        const imports =
          !worker && parsedImports.has(file)
            ? parsedImports.get(file)
            : remainingImports(text, worker);
        if (!imports) return [...links(file), ...prunable];
      }
    }
    return [...links(file), ...references(source)];
  });
  const liveMaps = new Set(
    chunks
      .filter((chunk) => live.has(chunk.fileName))
      .map((chunk) => chunk.sourcemapFileName),
  );
  for (const file of prunable) {
    if (live.has(file)) continue;
    const chunk = bundle[file];
    delete bundle[file];
    removed.add(file);
    const map = chunk?.type === 'chunk' ? chunk.sourcemapFileName : undefined;
    if (!map || liveMaps.has(map) || live.has(map)) continue;
    const asset = bundle[map];
    if (asset?.type !== 'asset') continue;
    const generated =
      chunk?.type === 'chunk' ? chunk.map?.toString() : undefined;
    if (generated === undefined) continue;
    const matches =
      typeof asset.source === 'string'
        ? asset.source === generated
        : Buffer.from(generated).equals(asset.source);
    if (matches) {
      delete bundle[map];
      removed.add(map);
    }
  }
  return removed;
};
