/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';
import type { ParsedCommandLine, RawCompilerOptions } from 'typescript/proto';
import { writeText } from '../io.js';
import { namespaces } from '../model.js';
import { declarationEntries } from '../typegen.js';

const relativePath = (from: string, to: string): string => {
  const pathname = path.relative(from, to).split(path.sep).join('/');
  return pathname.startsWith('../') ? pathname : `./${pathname}`;
};

export const writeBazelConfig = async (
  output: string,
  base: string,
  metadata: string,
  declaration: boolean,
  { options, projectReferences }: ParsedCommandLine,
): Promise<void> => {
  const outputRoot = path.dirname(path.resolve(output));
  const baseFile = path.resolve(base);
  // The config response serializes this path metadata in its raw options.
  const { baseUrl, pathsBasePath }: RawCompilerOptions = options;
  // An explicit baseUrl remains inherited. Otherwise adding paths to this
  // config changes the base to the generated file, so relocate old aliases.
  const destination = baseUrl ?? outputRoot;
  const source = baseUrl ?? pathsBasePath ?? path.dirname(baseFile);
  const managedAliases = /^(?:~keywords(?:$|\/)|~keywords-internal(?:$|\/))/;
  for (const alias of Object.keys(options.paths ?? {})) {
    if (managedAliases.test(alias))
      throw new Error(
        `The Bazel library already defines the managed alias ${alias}.`,
      );
  }
  const paths = new Map(
    Object.entries(options.paths ?? {}).map(([alias, entries]) => [
      alias,
      entries.map((entry) =>
        relativePath(destination, path.resolve(source, entry)),
      ),
    ]),
  );
  for (const ns of namespaces) {
    const name = ns === 'local' ? '~keywords' : `~keywords/${ns}`;
    paths.set(name, [
      relativePath(
        destination,
        path.resolve(path.dirname(metadata), declarationEntries[ns]),
      ),
    ]);
  }
  await writeText(
    output,
    `${JSON.stringify({
      extends: relativePath(outputRoot, baseFile),
      compilerOptions: { declaration, paths: Object.fromEntries(paths) },
      references: projectReferences?.map(({ path: reference, circular }) => ({
        path: relativePath(outputRoot, reference),
        circular: circular || undefined,
      })),
    })}\n`,
  );
};
