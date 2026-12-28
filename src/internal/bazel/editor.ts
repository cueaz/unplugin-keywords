/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { isAbsolute, join, normalize, resolve } from 'node:path';

import { types as t } from '@babel/core';

import { KeywordError } from '../diagnostics.js';
import { readLines } from '../io.js';
import { mergeManifest } from '../keyword-manifest.js';
import { KeywordInventory, type KeywordSnapshot } from '../model.js';
import { COMPONENT_FILE, SOURCE_FILE } from '../source-id.js';
import { publishEditorDeclarations } from '../typegen.js';

const workspacePath = (file: string) =>
  file.length > 0 &&
  !isAbsolute(file) &&
  !file.includes(':') &&
  file
    .split(/[\\/]/)
    .every(
      (part) =>
        part && part !== '.' && part !== '..' && part !== 'node_modules',
    );

// Both the manifest (runfiles) and its entries (source tree) are relative
// to their respective roots. Keep the package path for same-named IDE targets.
export const editorInputs = async (
  manifest: string | undefined,
  summary: string | undefined,
) => {
  const root = process.env.BUILD_WORKSPACE_DIRECTORY;
  const suffix = '_sources.txt';
  const target = manifest?.endsWith(suffix)
    ? normalize(manifest.slice(0, -suffix.length))
    : '';
  if (!root || !isAbsolute(root) || !manifest || !workspacePath(target))
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected a Bazel workspace and editor source manifest.',
    );
  const files = new Set<string>();
  for await (const file of readLines(manifest)) {
    if (!workspacePath(file))
      throw new KeywordError('INVALID_OPTIONS', 'Invalid editor source path.');
    if (SOURCE_FILE.test(file) || COMPONENT_FILE.test(file))
      files.add(resolve(root, file));
  }
  if (!files.size)
    throw new KeywordError(
      'INVALID_OPTIONS',
      'No first-party editor sources found.',
    );
  const inventory = new KeywordInventory();
  if (summary !== `${manifest.slice(0, -4)}.keywords.jsonl`)
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Invalid editor package manifest.',
    );
  await mergeManifest(summary, inventory);
  return {
    root,
    files,
    packages: inventory.keywords,
    outDir: join('.keywords', 'ide', target),
  };
};

// String export aliases require an extra symbol per key in the language
// server. Keep them for non-bindings and reserve the internal alias prefix.
const directBinding = (key: string) =>
  !key.startsWith('_$') &&
  key !== 'eval' &&
  key !== 'arguments' &&
  t.isValidIdentifier(key);

export const writeEditorDeclarations = (
  directory: string,
  keys: KeywordSnapshot,
) => publishEditorDeclarations(directory, keys, directBinding);
