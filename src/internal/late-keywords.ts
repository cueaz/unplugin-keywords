/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { types as t, transformSync } from '@babel/core';
import MagicString from 'magic-string';

import type { KeywordAllocation } from './allocation.js';
import { KeywordError } from './diagnostics.js';
import { keywordDigest } from './hash.js';
import {
  type ChunkImports,
  rewriteKeywordBranches,
} from './keyword-branches.js';
import { PENDING_KEYWORD } from './model.js';
import { bundleParserOptions } from './transform.js';

const PENDING_PREFIX = 'unplugin-keywords:pending:';

const isMarker = (value: string): boolean =>
  value.startsWith(PENDING_PREFIX) &&
  value.length === PENDING_PREFIX.length + 64 &&
  PENDING_KEYWORD.test(value);

export const verifyFinalKeywords = (code: string): void => {
  if (PENDING_KEYWORD.test(code))
    throw new KeywordError(
      'INVALID_MODULE',
      'An unresolved keyword reference reached the output.',
    );
};

export class LateKeywords {
  readonly #markers = new WeakMap<KeywordAllocation, Map<string, string>>();

  constructor(private readonly secret: string) {}

  #marker(key: string): string {
    return PENDING_PREFIX + keywordDigest(this.secret, 'pending/v3', key);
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
    pruning?: {
      chunk: ChunkImports;
      chunks: Readonly<Record<string, unknown>>;
      discarded: Map<string, Set<string>>;
      specialize: boolean;
    },
  ): { code: string; map: string | null } | null {
    if (!PENDING_KEYWORD.test(code)) return null;
    const markers = this.#markers.get(allocation);
    const literals = new WeakSet<t.StringLiteral>();
    const edits: { start: number; end: number; value: string }[] = [];
    transformSync(code, {
      babelrc: false,
      configFile: false,
      filename: file,
      sourceType: 'unambiguous',
      parserOpts: bundleParserOptions,
      code: false,
      plugins: [
        () => ({
          visitor: {
            Program: {
              exit(path) {
                if (
                  !pruning ||
                  (!pruning.specialize && !pruning.chunk.dynamicImports.length)
                )
                  return;
                const imports = rewriteKeywordBranches(
                  path,
                  literals,
                  pruning.chunk,
                  pruning.chunks,
                  pruning.specialize ? code : undefined,
                  (start, end, value) => edits.push({ start, end, value }),
                );
                if (imports.size)
                  pruning.discarded.set(pruning.chunk.fileName, imports);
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
    const mapped = sourcemap ? new MagicString(code) : undefined;
    let offset = 0;
    const parts: string[] = [];

    const insertion = ({ start, end }: (typeof edits)[number]) => start === end;

    for (const edit of edits.sort(
      (left, right) =>
        left.start - right.start ||
        Number(insertion(right)) - Number(insertion(left)) ||
        right.end - left.end,
    )) {
      if (edit.start < offset) {
        // Removing an import can cover a keyword edit inside its expression.
        if (edit.end <= offset) continue;
        throw new KeywordError(
          'INVALID_MODULE',
          'Keyword edits overlap in the generated output.',
        );
      }
      if (mapped) {
        if (insertion(edit)) mapped.appendLeft(edit.start, edit.value);
        else mapped.update(edit.start, edit.end, edit.value);
      } else parts.push(code.slice(offset, edit.start), edit.value);
      offset = edit.end;
    }
    if (mapped)
      return {
        code: mapped.toString(),
        map: mapped
          .generateMap({ file, source: file, hires: 'boundary' })
          .toString(),
      };
    parts.push(code.slice(offset));
    return { code: parts.join(''), map: null };
  }
}
