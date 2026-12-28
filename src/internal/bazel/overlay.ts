/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';

import type { ParsedCommandLine, RawCompilerOptions } from 'typescript/proto';

import { writeText } from '../generated-files.js';
import { declarationAliases } from '../typegen.js';

const relativePath = (from: string, to: string): string => {
  const pathname = path.relative(from, to).split(path.sep).join('/');
  return pathname.startsWith('../') ? pathname : `./${pathname}`;
};

export const writeBazelConfig = async (
  output: string,
  base: string,
  metadata: string,
  declaration: boolean,
  {
    options,
    projectReferences,
  }: Pick<ParsedCommandLine, 'options' | 'projectReferences'>,
): Promise<void> => {
  const outputRoot = path.dirname(path.resolve(output));
  const baseFile = path.resolve(base);
  const { baseUrl }: RawCompilerOptions = options;
  const destination = baseUrl ?? outputRoot;
  // TypeScript serializes the declaring config's directory but omits it
  // from the public type. Never guess the origin of an inherited alias.
  const source =
    baseUrl ?? ('pathsBasePath' in options ? options.pathsBasePath : undefined);
  const managedAliases = /^(?:~keywords(?:$|\/)|~keywords-internal(?:$|\/))/;
  const paths = new Map<string, string[]>();
  for (const [alias, entries] of Object.entries(options.paths ?? {})) {
    if (managedAliases.test(alias))
      throw new Error(
        `The Bazel library already defines the managed alias ${alias}.`,
      );
    paths.set(
      alias,
      entries.map((entry) => {
        if (path.isAbsolute(entry)) return relativePath(destination, entry);
        if (typeof source !== 'string' || !path.isAbsolute(source))
          throw new Error(
            `TypeScript did not report the base directory for paths alias ${alias} in ${base}.`,
          );
        return relativePath(destination, path.resolve(source, entry));
      }),
    );
  }
  for (const [name, file] of declarationAliases) {
    paths.set(name, [
      relativePath(destination, path.resolve(path.dirname(metadata), file)),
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
