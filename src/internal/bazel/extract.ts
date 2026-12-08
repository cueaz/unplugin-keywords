/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { extractFiles } from '../extract-files.js';
import { writeText } from '../io.js';
import { namespaces } from '../model.js';
import { runAction } from './args.js';

await runAction(async ([output, ...files]) => {
  if (!output) throw new Error('Expected a keyword manifest output.');
  const sets = await extractFiles(files);
  await writeText(
    output,
    `${JSON.stringify(
      Object.fromEntries(namespaces.map((ns) => [ns, [...sets[ns]].sort()])),
    )}\n`,
  );
});
