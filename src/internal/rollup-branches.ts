/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { posix } from 'node:path';
import { type NodePath, types as t } from '@babel/core';
import type { OutputBundle, OutputChunk } from 'rollup';

export interface ChunkImports {
  fileName: string;
  dynamicImports: string[];
}

type Range = { start: number; end: number };

const topLevelDeclaration = (path: NodePath<t.VariableDeclarator>): boolean => {
  const declaration = path.parentPath;
  return (
    declaration.parentPath?.isProgram() ||
    Boolean(
      declaration.parentPath?.isExportNamedDeclaration() &&
        declaration.parentPath.parentPath.isProgram(),
    )
  );
};

const comparisonWithKeyword = (
  path: NodePath<t.ConditionalExpression>,
  markers: WeakSet<t.StringLiteral>,
): boolean | undefined => {
  const test = path.node.test;
  if (!t.isBinaryExpression(test) || !['===', '!=='].includes(test.operator))
    return undefined;
  const name = t.isIdentifier(test.left) ? test.left : test.right;
  const literal = name === test.left ? test.right : test.left;
  if (!t.isIdentifier(name) || !t.isStringLiteral(literal)) return undefined;
  const binding = path.scope.getBinding(name.name);
  if (
    binding?.kind !== 'const' ||
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !topLevelDeclaration(binding.path) ||
    binding.path.node.end == null ||
    path.node.start == null ||
    binding.path.node.end >= path.node.start
  )
    return undefined;
  const init = binding.path.node.init;
  if (!t.isStringLiteral(init) || !markers.has(init)) return undefined;
  return test.operator === '==='
    ? init.value === literal.value
    : init.value !== literal.value;
};

export const foldKeywordImports = (
  program: NodePath<t.Program>,
  markers: WeakSet<t.StringLiteral>,
  chunk: ChunkImports,
  chunks: Readonly<Record<string, unknown>>,
  replace: (from: Range, to: Range) => void,
): string[] => {
  const imports = new Map<string, number>();
  const discarded = new Set<string>();
  const target = (node: t.Node): string | undefined => {
    if (!t.isImportExpression(node) || !t.isStringLiteral(node.source))
      return undefined;
    const specifier = node.source.value;
    if (!specifier.startsWith('./') && !specifier.startsWith('../'))
      return undefined;
    const file = posix.join(posix.dirname(chunk.fileName), specifier);
    return Object.hasOwn(chunks, file) ? file : undefined;
  };
  program.traverse({
    ImportExpression(path) {
      const file = target(path.node);
      if (file) imports.set(file, (imports.get(file) ?? 0) + 1);
    },
    ConditionalExpression: {
      exit(path) {
        const declaration = path.parentPath;
        const { node } = path;
        if (
          !declaration.isVariableDeclarator() ||
          declaration.node.init !== node ||
          !topLevelDeclaration(declaration)
        )
          return;
        const matches = comparisonWithKeyword(path, markers);
        if (matches === undefined) return;
        const keep = matches ? node.consequent : node.alternate;
        const drop = matches ? node.alternate : node.consequent;
        if (!target(keep)) return;
        const file = target(drop);
        if (
          !file ||
          !chunk.dynamicImports.includes(file) ||
          node.start == null ||
          node.end == null ||
          keep.start == null ||
          keep.end == null
        )
          return;
        imports.set(file, imports.get(file)! - 1);
        discarded.add(file);
        replace(
          { start: node.start, end: node.end },
          { start: keep.start, end: keep.end },
        );
        path.replaceWith(keep);
      },
    },
  });
  return [...discarded].filter((file) => imports.get(file) === 0);
};

const dependencies = (chunk: OutputChunk): string[] => [
  ...chunk.imports,
  ...chunk.dynamicImports,
  ...chunk.implicitlyLoadedBefore,
  ...chunk.referencedFiles,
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
const fileReferences = (files: Iterable<string>) => {
  const byBasename = new Map<string, string[]>();
  for (const file of files) {
    const base = posix.basename(file);
    const paths = byBasename.get(base);
    if (paths) paths.push(file);
    else byBasename.set(base, [file]);
  }
  const names = [...byBasename.keys()].sort((a, b) => b.length - a.length);
  const lengths = [...new Set(names.map((name) => name.length))];
  const pattern = new RegExp(
    `(?=(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`,
    'g',
  );
  return function* (text: string) {
    for (const [, longest] of text.matchAll(pattern)) {
      if (!longest) continue;
      for (const length of lengths) {
        if (length > longest.length) continue;
        const paths = byBasename.get(longest.slice(0, length));
        if (paths) yield* paths;
      }
    }
  };
};

export const removeDiscardedChunks = (
  bundle: OutputBundle,
  discarded: ReadonlySet<string>,
): void => {
  const chunks = Object.values(bundle).filter((item) => item.type === 'chunk');
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const links = (file: string): string[] => {
    const chunk = byName.get(file);
    return chunk ? dependencies(chunk) : [];
  };
  const candidates = reachable(
    chunks
      .filter((chunk) => discarded.has(chunk.preliminaryFileName))
      .map((chunk) => chunk.fileName),
    links,
  );
  const prunable = new Set<string>();
  const roots = new Set<string>();
  const allMaps = new Set<string>();
  for (const chunk of chunks) {
    if (chunk.sourcemapFileName) allMaps.add(chunk.sourcemapFileName);
    if (
      candidates.has(chunk.fileName) &&
      !chunk.isEntry &&
      !chunk.isImplicitEntry &&
      // Custom names with URL-escaped characters can be referenced by plugins.
      /^[\w.~-]+$/.test(posix.basename(chunk.fileName)) &&
      chunk.preliminaryFileName !== chunk.fileName
    )
      prunable.add(chunk.fileName);
    else roots.add(chunk.fileName);
  }
  if (!prunable.size) return;
  const references = fileReferences(prunable);
  for (const item of Object.values(bundle)) {
    if (item.type !== 'asset' || allMaps.has(item.fileName)) continue;
    const text =
      typeof item.source === 'string'
        ? item.source
        : Buffer.from(item.source).toString();
    for (const file of references(text)) roots.add(file);
  }
  const live = reachable(roots, (file) => {
    const chunk = byName.get(file);
    if (!chunk) return [];
    return [...dependencies(chunk), ...references(chunk.code)];
  });
  const liveMaps = new Set(
    chunks
      .filter((chunk) => live.has(chunk.fileName))
      .map((chunk) => chunk.sourcemapFileName),
  );
  for (const file of prunable) {
    if (live.has(file)) continue;
    const chunk = byName.get(file)!;
    delete bundle[file];
    const map = chunk.sourcemapFileName;
    if (!map || liveMaps.has(map) || live.has(map)) continue;
    const asset = bundle[map];
    if (asset?.type === 'asset' && asset.source === chunk.map?.toString())
      delete bundle[map];
  }
};
