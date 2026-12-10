/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readLines } from '../io.js';
import {
  type KeywordInventory,
  type KeywordSet,
  namespaces,
} from '../model.js';

export const manifestSuffix = '.keywords.jsonl';

export async function mergeManifest(
  file: string,
  inventory: KeywordInventory,
): Promise<void> {
  for await (const line of readLines(file)) {
    const entry: unknown = JSON.parse(line);
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      (entry[0] !== 'local' && entry[0] !== 'public' && entry[0] !== 'raw')
    )
      throw new Error(`Invalid keyword manifest: ${file}`);
    inventory.add(entry[0], entry[1]);
  }
}

export function* manifestText(keys: KeywordSet): Generator<string> {
  for (const namespace of namespaces)
    for (const keyword of [...keys[namespace]].sort())
      yield `${JSON.stringify([namespace, keyword])}\n`;
}
