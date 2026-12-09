/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';
import { writeText } from '../io.js';
import { namespaces } from '../model.js';
import { declarationEntries } from '../typegen.js';

export interface BazelCompilerConfig {
  baseUrl?: string;
  pathsBasePath?: string;
  paths?: Record<string, string[]>;
  projectReferences?:
    | readonly {
        path: string;
        circular?: boolean | undefined;
        prepend?: boolean | undefined;
      }[]
    | undefined;
}

const relativePath = (from: string, to: string): string => {
  const pathname = path.relative(from, to).split(path.sep).join('/');
  return pathname.startsWith('../') ? pathname : `./${pathname}`;
};

export const writeBazelConfig = async (
  output: string,
  base: string,
  metadata: string,
  declaration: boolean,
  options: BazelCompilerConfig,
): Promise<void> => {
  const outputRoot = path.dirname(path.resolve(output));
  const baseFile = path.resolve(base);
  // An explicit baseUrl remains inherited. Otherwise adding paths to this
  // config changes the base to the generated file, so relocate old aliases.
  const destination = options.baseUrl ?? outputRoot;
  const source =
    options.baseUrl ?? options.pathsBasePath ?? path.dirname(baseFile);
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
    if (paths.has(name))
      throw new Error(
        `The Bazel library already defines the managed alias ${name}.`,
      );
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
      references: options.projectReferences?.map(
        ({ path: reference, circular, prepend }) => ({
          path: relativePath(outputRoot, reference),
          circular: circular || undefined,
          prepend: prepend || undefined,
        }),
      ),
    })}\n`,
  );
};
