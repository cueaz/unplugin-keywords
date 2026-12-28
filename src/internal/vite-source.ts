/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { SourceMap, type SourceMapPayload } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractComponentKeywords,
  inspectVueComponent,
} from './component-keywords.js';
import { isMissing, readText } from './io.js';
import type { KeywordSnapshot, ObjectPropertyGraph } from './model.js';
import {
  COMPONENT_FILE,
  TYPED_SOURCE_FILE,
  VUE_TEMPLATE_REQUEST,
} from './source-id.js';
import { extractSourceKeywords, keywordCandidate } from './transform.js';

interface SourceContext {
  getModuleInfo?: (id: string) => unknown;
  getCombinedSourcemap?: () => SourceMapPayload;
  addWatchFile(id: string): void;
}

interface AuthoredMetadata {
  meta?: {
    keywordVueOwner?: string;
    keywordSource?: KeywordSnapshot | null;
  };
}

export const originalObjectChecks = (
  graph: ObjectPropertyGraph,
  context: Pick<SourceContext, 'getCombinedSourcemap'>,
): ObjectPropertyGraph => {
  try {
    const payload = context.getCombinedSourcemap?.();
    if (!payload?.mappings) return graph;
    const map = new SourceMap(payload);
    return {
      ...graph,
      objects: graph.objects.map((object) => {
        if (object.line === undefined) return object;
        const entry = map.findEntry(object.line - 1, object.column ?? 0);
        if (!('originalSource' in entry) || !entry.originalSource)
          return object;
        const source = entry.originalSource;
        const file = source.startsWith('file:')
          ? fileURLToPath(source)
          : resolve(dirname(graph.file), source);
        return {
          ...object,
          file,
          line: entry.originalLine + 1,
          column: entry.originalColumn,
        };
      }),
    };
  } catch {
    // A bad map from another transform must not hide a collision diagnostic.
    return graph;
  }
};

// The host can erase type references and split a component into several
// requests. Template bindings belong to the owner, not the generated JS.
export const viteSource = async (
  context: SourceContext,
  root: string,
  id: string,
  code: string,
  declarations: boolean,
) => {
  const file = id.split('?')[0]!;
  const template = VUE_TEMPLATE_REQUEST.test(id);
  const typed = id === file && TYPED_SOURCE_FILE.test(file);
  const info =
    template || typed
      ? (context.getModuleInfo?.(id) as AuthoredMetadata | undefined)
      : undefined;
  const captured = info?.meta?.keywordSource;
  if (typed && captured !== undefined) return { keys: captured ?? undefined };

  const owner = info?.meta?.keywordVueOwner;
  const path = owner ?? file;
  if (owner) context.addWatchFile(owner);
  const vue = owner !== undefined || file.endsWith('.vue');
  const component = COMPONENT_FILE.test(file) && !file.endsWith('.mdx');
  const inspect =
    vue ||
    (id === file &&
      ((declarations && (component || typed)) ||
        (file.endsWith('.astro') && keywordCandidate.test(code))));
  if (!inspect || !isAbsolute(path)) return;

  let source: string;
  try {
    source = await readText(path, { skipUnmarkedLargeSource: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (source === code || !keywordCandidate.test(source)) return;
  const details = vue
    ? await inspectVueComponent(path, source, root)
    : undefined;
  const bindings = details?.bindings.size
    ? { bindings: details.bindings, separateModule: template }
    : undefined;
  if (id !== file) return { bindings };
  const keys =
    details?.keys ??
    (component
      ? await extractComponentKeywords(file, source, 'compiled', root)
      : await extractSourceKeywords(source, file));
  return { bindings, keys };
};
