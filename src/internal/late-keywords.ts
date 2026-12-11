/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { types as t, transformSync } from '@babel/core';
import type { KeywordAllocation } from './allocation.js';
import { KeywordError } from './diagnostics.js';
import { keywordDigest } from './hash.js';
import { type ChunkImports, foldKeywordImports } from './rollup-branches.js';

const prefix = 'unplugin-keywords:pending:';
const pendingKeyword = /unplugin-keywords:pending:[a-f0-9]{64}/;
const isMarker = (value: string): boolean =>
  value.startsWith(prefix) &&
  value.length === prefix.length + 64 &&
  pendingKeyword.test(value);

export const verifyFinalKeywords = (code: string): void => {
  if (pendingKeyword.test(code))
    throw new KeywordError(
      'INVALID_MODULE',
      'An unresolved keyword reference reached the output.',
    );
};

export class LateKeywords {
  readonly #markers = new WeakMap<KeywordAllocation, Map<string, string>>();

  constructor(private readonly secret: string) {}

  #marker(key: string): string {
    return prefix + keywordDigest(this.secret, 'pending/v3', key);
  }

  prepare(allocation: KeywordAllocation, keys: Iterable<string>): void {
    const markers = new Map<string, string>();
    for (const key of keys) {
      const marker = this.#marker(key);
      const existing = markers.get(marker);
      if (existing !== undefined && existing !== key)
        throw new KeywordError(
          'COLLISION',
          'Two keywords have the same internal reference.',
        );
      markers.set(marker, key);
    }
    this.#markers.set(allocation, markers);
  }

  expression(key: string): string {
    // A standalone string argument survives property mangling.
    return `/* @__PURE__ */ globalThis(${JSON.stringify(this.#marker(key))})`;
  }

  replace(
    code: string,
    file: string,
    allocation: KeywordAllocation,
    sourcemap: boolean,
    inputSourceMap?: NonNullable<
      Parameters<typeof transformSync>[1]
    >['inputSourceMap'],
    rollup?: {
      chunk: ChunkImports;
      chunks: Readonly<Record<string, unknown>>;
      discarded: Set<string>;
    },
  ): { code: string; map: string | null } | null {
    if (!pendingKeyword.test(code)) return null;
    const markers = this.#markers.get(allocation);
    const literals = new WeakSet<t.StringLiteral>();
    const edits: { start: number; end: number; value: string }[] = [];
    const result = transformSync(code, {
      babelrc: false,
      configFile: false,
      filename: file,
      sourceFileName: file,
      sourceType: 'unambiguous',
      parserOpts: { allowReturnOutsideFunction: true },
      code: sourcemap,
      sourceMaps: sourcemap,
      ...(inputSourceMap && { inputSourceMap }),
      generatorOpts: { retainLines: true },
      plugins: [
        () => ({
          visitor: {
            Program: {
              exit(path) {
                if (!rollup) return;
                const removed = foldKeywordImports(
                  path,
                  literals,
                  rollup.chunk,
                  rollup.chunks,
                  (from, to) =>
                    edits.push({
                      ...from,
                      value: code.slice(to.start, to.end),
                    }),
                );
                if (!removed.length) return;
                const removedImports = new Set(removed);
                for (const file of removed) rollup.discarded.add(file);
                rollup.chunk.dynamicImports =
                  rollup.chunk.dynamicImports.filter(
                    (file) => !removedImports.has(file),
                  );
              },
            },
            CallExpression: (path) => {
              const { node } = path;
              const { callee, start, end } = node;
              const [marker] = node.arguments;
              if (
                node.arguments.length !== 1 ||
                !t.isIdentifier(callee, { name: 'globalThis' }) ||
                !t.isStringLiteral(marker) ||
                !isMarker(marker.value)
              )
                return;
              const key = markers?.get(marker.value);
              if (key === undefined || start == null || end == null)
                throw new KeywordError(
                  'INVALID_MODULE',
                  'An unknown keyword reference reached the output.',
                );
              const value = allocation.value('local', key);
              const comment = node.leadingComments?.at(-1);
              const from =
                comment?.type === 'CommentBlock' &&
                /^\s*[@#]__PURE__\s*$/.test(comment.value) &&
                comment.start != null &&
                comment.end != null &&
                !code.slice(comment.end, start).trim()
                  ? comment.start
                  : start;
              edits.push({ start: from, end, value: JSON.stringify(value) });
              const literal = t.inherits(t.stringLiteral(value), node);
              literals.add(literal);
              literal.leadingComments =
                node.leadingComments?.filter((item) => item.start !== from) ??
                null;
              path.replaceWith(literal);
            },
            StringLiteral(path) {
              if (isMarker(path.node.value))
                throw new KeywordError(
                  'INVALID_MODULE',
                  'A keyword reference was changed before it could be finalized.',
                );
            },
          },
        }),
      ],
    });
    if (!edits.length) return null;
    if (sourcemap && result?.code != null && result.map)
      return { code: result.code, map: JSON.stringify(result.map) };
    let offset = 0;
    const parts: string[] = [];
    for (const edit of edits.sort((a, b) => a.start - b.start)) {
      parts.push(code.slice(offset, edit.start), edit.value);
      offset = edit.end;
    }
    parts.push(code.slice(offset));
    return { code: parts.join(''), map: null };
  }
}
