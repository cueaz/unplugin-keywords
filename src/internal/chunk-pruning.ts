/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { posix } from 'node:path';
import { type NodePath, parseSync, types as t } from '@babel/core';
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

export interface ChunkImports {
  fileName: string;
  dynamicImports: string[];
}

type Primitive = string | number | boolean | null | undefined;
type Known = { value: Primitive; keyword: boolean };
const plain = (value: Primitive): Known => ({ value, keyword: false });

const keywordFacts = (
  program: t.Program,
  markers: WeakSet<t.StringLiteral>,
) => {
  const values = new WeakMap<t.Node, Known | undefined>();
  let hasEval: boolean | undefined;
  const evaluate = (path: NodePath | NodePath<null>): Known | undefined => {
    const { node } = path;
    if (!node || values.has(node)) return node ? values.get(node) : undefined;
    // Also serves as a conservative result while resolving a cyclic alias.
    values.set(node, undefined);
    const result = resolve(path);
    values.set(node, result);
    return result;
  };
  function resolve(path: NodePath): Known | undefined {
    if (path.isStringLiteral())
      return { value: path.node.value, keyword: markers.has(path.node) };
    if (path.isNumericLiteral() || path.isBooleanLiteral())
      return plain(path.node.value);
    if (path.isNullLiteral()) return plain(null);
    if (path.isIdentifier()) {
      const binding = path.scope.getBinding(path.node.name);
      if (
        !binding?.constant ||
        !binding.path.isVariableDeclarator() ||
        !t.isIdentifier(binding.path.node.id, { name: path.node.name }) ||
        !binding.path.node.init
      )
        return undefined;
      if (binding.kind !== 'const') {
        const declaration = binding.path.parentPath;
        // Rolldown can lower the generated binding to var. Its value is
        // established only after a preceding, unconditional initializer.
        if (
          binding.kind !== 'var' ||
          !declaration?.isVariableDeclaration() ||
          !declaration.parentPath?.isProgram() ||
          declaration.node.end == null ||
          path.node.start == null ||
          path.node.start < declaration.node.end ||
          path.findParent((parent) => parent.isFunction() || parent.isClass())
        )
          return undefined;
        hasEval ??= Boolean(
          t.traverseFast(program, (node) => {
            if (
              t.isCallExpression(node) &&
              t.isIdentifier(node.callee, { name: 'eval' })
            )
              return t.traverseFast.stop;
            return undefined;
          }),
        );
        if (hasEval) return undefined;
      }
      return evaluate(binding.path.get('init'));
    }
    if (path.isUnaryExpression({ operator: '!' })) {
      const operand = evaluate(path.get('argument'));
      if (operand) return { value: !operand.value, keyword: operand.keyword };
    }
    if (path.isUnaryExpression({ operator: 'void' })) return plain(undefined);
    if (path.isMemberExpression()) {
      const { computed, property } = path.node;
      if (
        (!computed && t.isIdentifier(property, { name: 'length' })) ||
        (computed && t.isStringLiteral(property, { value: 'length' }))
      ) {
        const object = evaluate(path.get('object'));
        if (object && typeof object.value === 'string')
          return { value: object.value.length, keyword: object.keyword };
      }
    }
    if (path.isBinaryExpression()) {
      const { operator } = path.node;
      if (operator !== '===' && operator !== '!==') return undefined;
      const left = evaluate(path.get('left'));
      const right = evaluate(path.get('right'));
      if (left && right)
        return {
          value:
            operator === '==='
              ? left.value === right.value
              : left.value !== right.value,
          keyword: left.keyword || right.keyword,
        };
    }
    if (path.isLogicalExpression()) {
      const left = evaluate(path.get('left'));
      if (!left || !continues(path.node.operator, left.value)) return left;
      const right = evaluate(path.get('right'));
      if (right)
        return { value: right.value, keyword: left.keyword || right.keyword };
    }
    if (path.isConditionalExpression()) {
      const test = evaluate(path.get('test'));
      if (!test) return undefined;
      const selected = evaluate(
        path.get(test.value ? 'consequent' : 'alternate'),
      );
      if (selected)
        return {
          value: selected.value,
          keyword: test.keyword || selected.keyword,
        };
    }
    if (path.isSequenceExpression()) {
      const last = path.get('expressions').at(-1);
      if (last) return evaluate(last);
    }
    return undefined;
  }
  return evaluate;
};

const continues = (operator: '&&' | '||' | '??', value: Primitive): boolean =>
  operator === '&&'
    ? Boolean(value)
    : operator === '||'
      ? !value
      : value == null;

const switchRange = (
  path: NodePath<t.SwitchStatement>,
  evaluate: ReturnType<typeof keywordFacts>,
): { first: number; last: number } | undefined => {
  const discriminant = evaluate(path.get('discriminant'));
  if (!discriminant) return undefined;
  let dependsOnKeyword = discriminant.keyword;
  let first = -1;
  let fallback = -1;
  const cases = path.get('cases');
  for (const [index, arm] of cases.entries()) {
    const test = arm.get('test');
    if (!test.node) {
      fallback = index;
      continue;
    }
    const value = evaluate(test);
    if (!value) return undefined;
    dependsOnKeyword ||= value.keyword;
    if (value.value === discriminant.value) {
      first = index;
      break;
    }
  }
  if (!dependsOnKeyword) return undefined;
  if (first === -1) first = fallback;
  const terminator = cases.findIndex(
    ({ node }, index) =>
      index >= first &&
      node.consequent.some(
        (statement) =>
          (t.isBreakStatement(statement) && !statement.label) ||
          t.isReturnStatement(statement) ||
          t.isThrowStatement(statement),
      ),
  );
  return { first, last: terminator < 0 ? cases.length : terminator };
};

// Only the unreachable import is replaced. Tests, effects, declarations and
// lexical scopes in the surrounding control flow are left to the host.
const obsoleteImport = (
  path: NodePath<t.ImportExpression>,
  evaluate: ReturnType<typeof keywordFacts>,
  switches: WeakMap<t.SwitchStatement, ReturnType<typeof switchRange>>,
): boolean => {
  let child: NodePath = path;
  let parent: NodePath | null = child.parentPath;
  while (parent) {
    if (
      parent.isClass() ||
      (parent.isFunction() &&
        !parent.isArrowFunctionExpression() &&
        !parent.isFunctionExpression())
    )
      return false;
    if (parent.isIfStatement() || parent.isConditionalExpression()) {
      if (child.key === 'consequent' || child.key === 'alternate') {
        const test = evaluate(parent.get('test'));
        if (
          test?.keyword &&
          Boolean(test.value) !== (child.key === 'consequent')
        )
          return true;
      }
    } else if (parent.isLogicalExpression() && child.key === 'right') {
      const left = evaluate(parent.get('left'));
      if (left?.keyword && !continues(parent.node.operator, left.value))
        return true;
    } else if (
      (parent.isWhileStatement() && child.key === 'body') ||
      (parent.isForStatement() &&
        (child.key === 'body' || child.key === 'update'))
    ) {
      const test = evaluate(parent.get('test'));
      if (test?.keyword && !test.value) return true;
    } else if (parent.isSwitchCase() && child.listKey === 'consequent') {
      const statement = parent.parentPath;
      if (statement.isSwitchStatement() && typeof parent.key === 'number') {
        if (!switches.has(statement.node))
          switches.set(statement.node, switchRange(statement, evaluate));
        const range = switches.get(statement.node);
        if (
          range &&
          (range.first < 0 ||
            parent.key < range.first ||
            parent.key > range.last)
        )
          return true;
      }
    }
    child = parent;
    parent = child.parentPath;
  }
  return false;
};

const relativeImport = (
  importer: string,
  source: string,
): string | undefined =>
  source.startsWith('./') || source.startsWith('../')
    ? posix.join(posix.dirname(importer), source)
    : undefined;

export const literalSpecifier = (source: t.Node): string | undefined => {
  if (t.isStringLiteral(source)) return source.value;
  if (t.isTemplateLiteral(source) && source.expressions.length === 0)
    return source.quasis[0]?.value.cooked ?? undefined;
  return undefined;
};

const portableFileName = /^[\w.~-]+$/;
const decodePathCharacters = (value: string): string =>
  value.replace(/%([\da-f]{2})/gi, (encoded, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return portableFileName.test(character) ? character : encoded;
  });

export const trackKeywordImports = (
  program: NodePath<t.Program>,
  markers: WeakSet<t.StringLiteral>,
  chunk: ChunkImports,
  chunks: Readonly<Record<string, unknown>>,
  replace: (start: number, end: number) => void,
): Set<string> => {
  const live = new Set<string>();
  const discarded = new Set<string>();
  const evaluate = keywordFacts(program.node, markers);
  const switches = new WeakMap<
    t.SwitchStatement,
    ReturnType<typeof switchRange>
  >();
  const dependencies = new Set(chunk.dynamicImports);
  let hasComputedImport = false;
  program.traverse({
    ImportExpression(path) {
      const { node } = path;
      const specifier = literalSpecifier(node.source);
      if (specifier === undefined) {
        hasComputedImport = true;
        return;
      }
      const file = relativeImport(chunk.fileName, specifier);
      if (!file || !dependencies.has(file) || !Object.hasOwn(chunks, file))
        return;
      if (
        node.start == null ||
        node.end == null ||
        node.options != null ||
        !obsoleteImport(path, evaluate, switches)
      ) {
        live.add(file);
        return;
      }
      discarded.add(file);
      replace(node.start, node.end);
      path.replaceWith(
        t.inherits(t.unaryExpression('void', t.numericLiteral(0)), node),
      );
    },
  });
  if (hasComputedImport) return new Set();
  for (const file of live) discarded.delete(file);
  return discarded;
};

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
      portableFileName.test(posix.basename(chunk.fileName)) &&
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
      portableFileName.test(posix.basename(item.fileName))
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
