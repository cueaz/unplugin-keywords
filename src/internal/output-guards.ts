/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { existsSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import { parseSync, types as t } from '@babel/core';

import { KEYWORD_MAP_HEADER } from './allocation.js';
import { literalSpecifier } from './chunk-pruning.js';
import { KeywordError } from './diagnostics.js';
import { generatedFileState, verifyGeneratedFile } from './generated-files.js';
import { isMissing } from './io.js';
import { verifyFinalKeywords } from './late-keywords.js';
import { isKeywordModule } from './modules.js';
import { bundleParserOptions, keywordCandidate } from './transform.js';
import {
  KEYWORD_VIRTUAL_ID,
  UNRESOLVED_KEYWORD_MODULE,
  viteDevelopmentId,
} from './virtual-keywords.js';

export const mapHeader = Buffer.from(KEYWORD_MAP_HEADER);

// Never silently expose a previous build's dictionary when starting Vite.
// Check the format marker so an unrelated keywords.json remains usable.
export const checkServedMaps = async (
  root: string,
  configured: boolean | string | undefined,
) => {
  const candidates = new Set([join(root, 'keywords.json')]);
  if (typeof configured === 'string') candidates.add(resolve(root, configured));
  for (const candidate of candidates) {
    const directory = dirname(candidate);
    const extension = extname(candidate);
    const stem = basename(candidate, extension);
    const names = await readdir(directory).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    for (const name of names) {
      if (
        name !== basename(candidate) &&
        !(name.startsWith(`${stem}.`) && name.endsWith(extension))
      )
        continue;
      const file = join(directory, name);
      if (generatedFileState(file, mapHeader) === 'generated')
        throw new KeywordError(
          'INVALID_OPTIONS',
          'Move the private keyword map away from the dev server and disable exportMap while serving.',
          { location: { file } },
        );
    }
  }
};

export const isKeywordRequest = (id: string): boolean =>
  isKeywordModule(id) ||
  id === UNRESOLVED_KEYWORD_MODULE ||
  KEYWORD_VIRTUAL_ID.test(id) ||
  viteDevelopmentId.test(id);

export const externalKeyword = (): KeywordError =>
  new KeywordError(
    'INVALID_MODULE',
    'An unresolved keyword import reached an application bundle. Check external settings and plugin order.',
  );

export const rejectKeywordExternals = (external?: readonly string[]): void => {
  if (external?.some((id) => !id.includes('*') && isKeywordRequest(id))) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Keyword imports must be bundled. Remove keyword modules from the external list.',
    );
  }
};

export function rejectExternalPackages(
  external: boolean | readonly string[] | undefined,
  packages: readonly string[],
): void {
  if (!external || !packages.length) return;

  const excluded =
    external === true ||
    external.some((entry) =>
      packages.some((name) => entry === name || entry.startsWith(`${name}/`)),
    );
  if (excluded) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Keywordified dependencies must pass through the application bundler. Remove them from server externals.',
    );
  }
}

export type OutputBundle = Record<
  string,
  {
    type: string;
    code?: string;
    imports?: string[];
    dynamicImports?: string[];
  }
>;

export interface OutputPaths {
  dir?: string | undefined;
  file?: string | undefined;
  sourcemapFile?: string | undefined;
}

// Outputs may be missing before the build. Resolve any existing ancestor so
// a symlink to an output directory does not bypass the check.
const canonicalPath = (file: string): string => {
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
    const parent = dirname(file);
    return parent === file ? file : join(canonicalPath(parent), basename(file));
  }
};

const inside = (directory: string, file: string): boolean => {
  const difference = relative(directory, file);
  return (
    difference !== '..' &&
    !difference.startsWith(`..${sep}`) &&
    !isAbsolute(difference)
  );
};

// A not-yet-created output has no canonical filesystem spelling to compare.
const foldPath = (file: string): string =>
  (process.platform === 'win32' ? file.replace(/[ .]+(?=\\|$)/g, '') : file)
    .normalize('NFC')
    .toUpperCase();

export const verifyOutput = (bundle: OutputBundle): void => {
  for (const output of Object.values(bundle)) {
    if (
      output.type === 'chunk' &&
      (output.imports?.some(isKeywordRequest) ||
        output.dynamicImports?.some(isKeywordRequest))
    ) {
      throw externalKeyword();
    }
    if (output.type === 'chunk' && output.code)
      verifyFinalKeywords(output.code);
  }
};

export const verifyBufferedImports = (code: string): void => {
  verifyFinalKeywords(code);
  if (
    !/\0|\\(?:0|x00|u0000|u\{0+\})/.test(code) &&
    !keywordCandidate.test(code)
  )
    return;
  const ast = parseSync(code, {
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
    parserOpts: bundleParserOptions,
  });
  if (!ast) return;
  t.traverseFast(ast, (node) => {
    if (
      t.isImportDeclaration(node) ||
      t.isExportNamedDeclaration(node) ||
      t.isExportAllDeclaration(node) ||
      t.isImportExpression(node)
    ) {
      const specifier = node.source && literalSpecifier(node.source);
      if (specifier && isKeywordRequest(specifier)) throw externalKeyword();
    }
    if (t.isCallExpression(node) && node.arguments.length === 1) {
      const specifier = literalSpecifier(node.arguments[0]!);
      if (
        specifier &&
        (specifier === UNRESOLVED_KEYWORD_MODULE ||
          KEYWORD_VIRTUAL_ID.test(specifier) ||
          viteDevelopmentId.test(specifier) ||
          (t.isIdentifier(node.callee) &&
            ['require', '__require'].includes(node.callee.name) &&
            isKeywordModule(specifier)))
      )
        throw externalKeyword();
    }
  });
};

export const verifyExportMap = (
  path: string | undefined,
  { file, dir, sourcemapFile }: OutputPaths,
  bundle?: OutputBundle,
): void => {
  if (!path) return;
  const map = canonicalPath(path);
  const files = file
    ? [
        file,
        sourcemapFile ?? `${file}.map`,
        ...Object.keys(bundle ?? {}).map((asset) =>
          resolve(dirname(file), asset),
        ),
      ]
    : [];
  const directory = dir ? canonicalPath(resolve(dir)) : undefined;
  if (
    (directory !== undefined &&
      (inside(directory, map) ||
        (!existsSync(directory) &&
          inside(foldPath(directory), foldPath(map))))) ||
    files.some((file) => {
      const output = canonicalPath(resolve(file));
      return (
        output === map ||
        (foldPath(output) === foldPath(map) &&
          (!existsSync(output) || !existsSync(map)))
      );
    })
  ) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Place the private keyword map outside the bundle outputs.',
    );
  }
  verifyGeneratedFile(path, mapHeader);
};
