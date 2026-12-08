/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';
import pLimit from 'p-limit';
import { readText } from '../io.js';
import {
  assertKeyword,
  emptyKeywords,
  type KeywordSet,
  limits,
  mergeKeywords,
  namespaces,
} from '../model.js';
import { writeDeclarations } from '../typegen.js';
import { runAction } from './args.js';

const readManifest = async (file: string): Promise<KeywordSet> => {
  const data: unknown = JSON.parse(await readText(file, limits.sourceSetBytes));
  if (
    typeof data !== 'object' ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).length !== namespaces.length
  )
    throw new Error(`Invalid keyword manifest: ${file}`);
  const result = emptyKeywords();
  for (const ns of namespaces) {
    const keys = (data as Record<string, unknown>)[ns];
    if (!Object.hasOwn(data, ns) || !Array.isArray(keys)) {
      throw new Error(`Invalid keyword manifest: ${file}`);
    }
    for (const key of keys as unknown[]) {
      assertKeyword(key);
      result[ns].add(key);
    }
  }
  return result;
};

await runAction(async ([output, ...files]) => {
  if (!output || path.basename(output) !== 'package.json') {
    throw new Error('Expected the generated declaration package.json.');
  }
  const sets = await pLimit(16).map(new Set(files), readManifest);
  await writeDeclarations(path.dirname(output), mergeKeywords(sets));
});
