/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { NodePath } from '@babel/core';
import {
  type InputOptions,
  type PluginObject,
  types as t,
  transformSync,
} from '@babel/core';
import { analyze, isRuntime } from './analyze.js';
import { TOKEN_INITIAL_ALPHABET } from './constants.js';
import { KeywordError, sourceError } from './diagnostics.js';
import {
  declarationValue,
  emptyKeywords,
  type KeywordImportBinding,
  type KeywordSet,
  type Namespace,
  type ObjectKeyword,
  type ObjectPropertyGraph,
} from './model.js';
import {
  developmentRoute,
  groupExportName,
  keywordGroupRoute,
  keywordRoute,
  parseKeywordModule,
} from './modules.js';
import {
  DECLARATION_FILE,
  JSX_SOURCE_FILE,
  TYPED_SOURCE_FILE,
} from './source-id.js';
import { prepareVueBindings } from './vue-keyword-bindings.js';

export type { KeywordSet } from './model.js';

export const bundleParserOptions = {
  allowReturnOutsideFunction: true,
  plugins: ['jsx', 'decorators', 'decoratorAutoAccessors'],
} satisfies NonNullable<InputOptions['parserOpts']>;

export interface TransformResult {
  readonly code: string;
  readonly map: string | null;
  readonly keywords: KeywordSet;
}
interface BindingTransformResult extends TransformResult {
  readonly forwarded: readonly [string, ObjectKeyword][];
  readonly objectChecks: ObjectPropertyGraph | undefined;
  readonly runtimeKeywords: KeywordSet;
}
const exportedKeyword = (
  specifier: t.ExportSpecifier,
  keyword?: string,
): string => {
  const local = specifier.local as t.Identifier | t.StringLiteral;
  return keyword ?? (t.isIdentifier(local) ? local.name : local.value);
};

const runtimeKeywords = ({
  occurrences,
  exports,
}: ReturnType<typeof analyze>): KeywordSet => {
  const keys = emptyKeywords();
  for (const occurrence of occurrences)
    if (isRuntime(occurrence))
      keys[occurrence.imported.namespace].add(occurrence.key);
  for (const { path, namespace, keyword } of exports) {
    if (path.node.exportKind === 'type') continue;
    for (const specifier of path.node.specifiers)
      if (t.isExportSpecifier(specifier) && specifier.exportKind !== 'type')
        keys[namespace].add(exportedKeyword(specifier, keyword));
  }
  return keys;
};

const atSource = <T extends t.Node>(replacement: T, original: t.Node): T => {
  if (original.loc) replacement.loc = original.loc;
  return replacement;
};

const retainedTypeImports = (
  node: t.ImportDeclaration,
  specifiers: t.ImportDeclaration['specifiers'],
): t.ImportDeclaration[] => {
  if (!specifiers.length) return [];
  const groups =
    specifiers.length > 1 && t.isImportDefaultSpecifier(specifiers[0])
      ? [specifiers.slice(0, 1), specifiers.slice(1)]
      : [specifiers];
  return groups.map((group) => {
    const declaration = t.importDeclaration(group, t.cloneNode(node.source));
    declaration.importKind = 'type';
    for (const specifier of group)
      if (t.isImportSpecifier(specifier)) specifier.importKind = 'value';
    return atSource(declaration, node);
  });
};

const preserveDevelopmentBindings = ({
  imports,
  exports,
  occurrences,
  retainedTypes,
}: ReturnType<typeof analyze>): void => {
  const runtimeKeys = new Map<t.ImportDeclaration, Set<string>>();
  const runtimeBindings = new Set<t.Identifier>();
  for (const occurrence of occurrences) {
    const { imported, key } = occurrence;
    if (!isRuntime(occurrence)) {
      retainedTypes.add(imported.local);
      continue;
    }
    runtimeBindings.add(imported.local);
    let keys = runtimeKeys.get(imported.declaration);
    if (!keys) {
      keys = new Set();
      runtimeKeys.set(imported.declaration, keys);
    }
    keys.add(key);
  }
  for (const path of imports) {
    const { node } = path;
    if (node.importKind === 'type') continue;
    const keys = runtimeKeys.get(node);
    const types = node.specifiers.filter(
      (specifier) =>
        !runtimeBindings.has(specifier.local) &&
        (retainedTypes.has(specifier.local) ||
          (t.isImportSpecifier(specifier) && specifier.importKind === 'type')),
    );
    const declarations = retainedTypeImports(node, types);
    if (declarations.length) path.insertBefore(declarations);
    if (!keys) {
      path.remove();
      continue;
    }
    node.specifiers = node.specifiers.filter((specifier) =>
      runtimeBindings.has(specifier.local),
    );
    const route = parseKeywordModule(node.source.value);
    if (route && route.keyword === undefined) {
      node.source = atSource(
        t.stringLiteral(developmentRoute(route.namespace, keys)),
        node.source,
      );
    }
  }
  for (const { path, namespace, keyword } of exports) {
    const { node } = path;
    if (keyword !== undefined || node.exportKind === 'type' || !node.source)
      continue;
    const keys = node.specifiers.flatMap((specifier) => {
      if (!t.isExportSpecifier(specifier) || specifier.exportKind === 'type')
        return [];
      return [exportedKeyword(specifier)];
    });
    if (keys.length) {
      const types = node.specifiers.filter(
        (specifier) =>
          t.isExportSpecifier(specifier) && specifier.exportKind === 'type',
      );
      if (types.length) {
        path.insertBefore(
          atSource(
            t.exportNamedDeclaration(null, types, t.cloneNode(node.source)),
            node,
          ),
        );
        node.specifiers = node.specifiers.filter(
          (specifier) => !types.includes(specifier),
        );
      }
      node.source = atSource(
        t.stringLiteral(developmentRoute(namespace, keys)),
        node.source,
      );
    }
  }
};

// Virtual JS exports are untyped in Bun's AOT checker. Give a key the same
// type as its generated declaration. Bun erases the assertion before emission.
const lowerTypedBindings = (
  program: NodePath<t.Program>,
  current: ReturnType<typeof analyze>,
  route: typeof keywordRoute,
) => {
  if (current.retainedTypes.size)
    throw new KeywordError(
      'UNSUPPORTED_SYNTAX',
      'Use explicit keyword members in a typed Bun bundle.',
    );
  const declarations: (t.ImportDeclaration | t.VariableDeclaration)[] = [];
  const names = new Map<string, t.Identifier>();
  const binding = (namespace: Namespace, key: string) => {
    const value = declarationValue(namespace, key);
    let id = names.get(value);
    if (!id) {
      id = program.scope.generateUidIdentifier('v');
      names.set(value, id);
      const imported = program.scope.generateUidIdentifier('i');
      declarations.push(
        t.importDeclaration(
          [t.importDefaultSpecifier(imported)],
          t.stringLiteral(route(namespace, key)),
        ),
      );
      declarations.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            id,
            t.tsAsExpression(
              t.cloneNode(imported),
              t.tsLiteralType(t.stringLiteral(value)),
            ),
          ),
        ]),
      );
    }
    return t.cloneNode(id);
  };
  for (const { path, imported, key, kind } of current.occurrences) {
    const ns = imported.namespace;
    const replacement =
      kind === 'query'
        ? t.tsLiteralType(t.stringLiteral(declarationValue(ns, key)))
        : kind === 'type-key'
          ? t.stringLiteral(declarationValue(ns, key))
          : kind === 'jsx'
            ? t.jsxIdentifier(binding(ns, key).name)
            : binding(ns, key);
    path.replaceWith(atSource(replacement, path.node));
  }
  for (const { path, namespace, keyword } of current.exports) {
    for (const specifier of path.node.specifiers)
      if (t.isExportSpecifier(specifier))
        specifier.local = binding(
          namespace,
          exportedKeyword(specifier, keyword),
        );
    path.node.source = null;
  }
  for (const path of current.imports) path.remove();
  program.unshiftContainer('body', declarations);
};

const lowerKeywordBindings = (
  program: NodePath<t.Program>,
  current: ReturnType<typeof analyze>,
  routeFor = keywordRoute,
  groupRouteFor?: typeof keywordGroupRoute,
): void => {
  const declarations: t.ImportDeclaration[] = [];
  const identifiers = {
    local: new Map<string, t.Identifier>(),
    public: new Map<string, t.Identifier>(),
    raw: new Map<string, t.Identifier>(),
  };
  const groupFor = (
    ns: Namespace,
    names: Iterable<string>,
    useTable = false,
  ) => {
    if (!groupRouteFor) return undefined;
    const keys = [...new Set(names)].sort();
    if (keys.length < 2) return undefined;
    return {
      route: groupRouteFor(ns, keys, useTable),
      indices: new Map(keys.map((key, index) => [key, index])),
      tableBinding: useTable
        ? program.scope.generateUidIdentifier('v')
        : undefined,
      imports: [] as t.ImportSpecifier[],
    };
  };
  const runtimeKeys = emptyKeywords();
  const identifierKeys = emptyKeywords();
  const repeatedKeys = emptyKeywords();
  for (const occurrence of current.occurrences) {
    const {
      imported: { namespace },
      key,
      kind,
    } = occurrence;
    if (kind !== 'value') identifierKeys[namespace].add(key);
    if (isRuntime(occurrence)) {
      if (runtimeKeys[namespace].has(key)) repeatedKeys[namespace].add(key);
      runtimeKeys[namespace].add(key);
    }
  }
  // Value expressions can share a table. JSX, type queries and exports need bindings.
  const groupBindings = (ns: Namespace) => {
    const names: string[] = [];
    const values: string[] = [];
    for (const key of runtimeKeys[ns])
      (identifierKeys[ns].has(key) ? names : values).push(key);
    // Small reused groups benefit from short named bindings after minification.
    // Dense groups share a table to keep their emitted binding count small.
    const useTable =
      values.length > TOKEN_INITIAL_ALPHABET.length ||
      values.every((key) => !repeatedKeys[ns].has(key));
    if (!useTable) names.push(...values);
    return {
      named: groupFor(ns, names),
      table: useTable ? groupFor(ns, values, true) : undefined,
    };
  };
  const groups = {
    local: groupBindings('local'),
    public: groupBindings('public'),
    raw: groupBindings('raw'),
  };
  const identifier = (ns: Namespace, key: string): t.Identifier => {
    const byKeyword = identifiers[ns];
    let value = byKeyword.get(key);
    if (!value) {
      value = program.scope.generateUidIdentifier('v');
      byKeyword.set(key, value);
      const group = groups[ns].named;
      const index = group?.indices.get(key);
      if (group && index !== undefined)
        group.imports.push(
          t.importSpecifier(value, t.identifier(groupExportName(index))),
        );
      else {
        const declaration = t.importDeclaration(
          [t.importDefaultSpecifier(value)],
          t.stringLiteral(routeFor(ns, key)),
        );
        if (!runtimeKeys[ns].has(key)) declaration.importKind = 'type';
        declarations.push(declaration);
      }
    }
    return t.cloneNode(value);
  };
  for (const occurrence of current.occurrences) {
    const group = groups[occurrence.imported.namespace].table;
    const index = group?.indices.get(occurrence.key);
    if (group?.tableBinding && index !== undefined) {
      occurrence.path.replaceWith(
        atSource(
          t.memberExpression(
            t.cloneNode(group.tableBinding),
            t.numericLiteral(index),
            true,
          ),
          occurrence.path.node,
        ),
      );
      continue;
    }
    const value = identifier(occurrence.imported.namespace, occurrence.key);
    const replacement =
      occurrence.kind === 'jsx'
        ? t.jsxIdentifier(value.name)
        : occurrence.kind === 'query'
          ? t.tsTypeQuery(value)
          : value;
    occurrence.path.replaceWith(atSource(replacement, occurrence.path.node));
  }
  for (const group of current.exports) {
    if (group.path.node.exportKind === 'type') continue;
    const replacements: t.ExportNamedDeclaration[] = [];
    const getKey = (specifier: t.ExportSpecifier): string =>
      exportedKeyword(specifier, group.keyword);
    const batch = groupFor(
      group.namespace,
      group.path.node.specifiers
        .filter(
          (specifier): specifier is t.ExportSpecifier =>
            t.isExportSpecifier(specifier) && specifier.exportKind !== 'type',
        )
        .map(getKey),
    );
    const grouped: t.ExportSpecifier[] = [];
    for (const specifier of group.path.node.specifiers) {
      if (!t.isExportSpecifier(specifier)) continue;
      if (specifier.exportKind === 'type')
        replacements.push(
          t.exportNamedDeclaration(
            null,
            [t.cloneNode(specifier)],
            t.cloneNode(group.path.node.source!),
          ),
        );
      else {
        const key = getKey(specifier);
        const index = batch?.indices.get(key);
        if (index !== undefined)
          grouped.push(
            t.exportSpecifier(
              t.identifier(groupExportName(index)),
              t.cloneNode(specifier.exported),
            ),
          );
        else
          replacements.push(
            t.exportNamedDeclaration(
              null,
              [
                t.exportSpecifier(
                  t.identifier('default'),
                  t.cloneNode(specifier.exported),
                ),
              ],
              t.stringLiteral(routeFor(group.namespace, key)),
            ),
          );
      }
    }
    if (batch)
      replacements.push(
        t.exportNamedDeclaration(null, grouped, t.stringLiteral(batch.route)),
      );
    group.path.replaceWithMultiple(replacements);
  }
  for (const declaration of current.imports) {
    if (declaration.node.importKind === 'type') continue;
    const retained = declaration.node.specifiers.filter(
      (s) =>
        (t.isImportSpecifier(s) && s.importKind === 'type') ||
        current.retainedTypes.has(s.local),
    );
    if (retained.length)
      declaration.replaceWithMultiple(
        retainedTypeImports(declaration.node, retained),
      );
    else declaration.remove();
  }
  for (const group of Object.values(groups)) {
    if (group.table?.tableBinding)
      declarations.push(
        t.importDeclaration(
          [t.importDefaultSpecifier(group.table.tableBinding)],
          t.stringLiteral(group.table.route),
        ),
      );
    if (group.named?.imports.length)
      declarations.push(
        t.importDeclaration(
          group.named.imports,
          t.stringLiteral(group.named.route),
        ),
      );
  }
  program.unshiftContainer('body', declarations);
};

interface AnalysisContext {
  readonly aotRoute?: typeof keywordRoute;

  readonly published?: boolean;
  readonly preserveBindings?: boolean;
  readonly bindingRoute?: typeof keywordRoute;
  readonly groupRoute?: typeof keywordGroupRoute;
  readonly checkObjects?: boolean;
  readonly onImport?: (node: t.ImportDeclaration) => void;
  readonly prepare?: PrepareBindings;
}

type PrepareBindings = (program: NodePath<t.Program>) => void;

interface VueTemplateBindings {
  readonly bindings: ReadonlyMap<string, KeywordImportBinding>;
  readonly separateModule: boolean;
}

const compile = (
  code: string,
  id: string,
  transform: boolean,
  context: AnalysisContext = {},
): BindingTransformResult | null => {
  if (typeof code !== 'string' || typeof id !== 'string' || !id.length)
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected source text and a source filename.',
    );
  let analysis: ReturnType<typeof analyze> | undefined;
  let runtime = emptyKeywords();
  const plugin: PluginObject = {
    visitor: {
      Program(program) {
        context.prepare?.(program);
        const current = analyze(program, id, {
          published: !!context.published,
          collectProperties: !!context.checkObjects,
          aot: !!context.aotRoute,
        });
        analysis = current;
        if (context.onImport)
          for (const path of current.imports)
            if (path.parentPath.isProgram()) context.onImport(path.node);
        if (!transform || !current.relevant) return;
        runtime = runtimeKeywords(current);
        if (context.aotRoute) {
          lowerTypedBindings(program, current, context.aotRoute);
          return;
        }
        if (context.preserveBindings) {
          preserveDevelopmentBindings(current);
          return;
        }
        lowerKeywordBindings(
          program,
          current,
          context.bindingRoute,
          context.groupRoute,
        );
      },
    },
  };
  const typescript = TYPED_SOURCE_FILE.test(id);
  const declaration = DECLARATION_FILE.test(id);
  const language: ['typescript', { dts: boolean }] = [
    'typescript',
    { dts: declaration },
  ];
  const transformSource = (decorators: 'decorators' | 'decorators-legacy') =>
    transformSync(code, {
      filename: id,
      babelrc: false,
      configFile: false,
      sourceMaps: transform,
      ast: false,
      code: transform,
      plugins: [() => plugin],
      parserOpts: {
        sourceType: /\.cjs$/.test(id) ? 'commonjs' : 'unambiguous',
        allowReturnOutsideFunction: id.endsWith('.astro.tsx'),
        plugins: [
          decorators,
          'decoratorAutoAccessors',
          ...(typescript ? [language] : []),
          ...(JSX_SOURCE_FILE.test(id) || !typescript ? ['jsx' as const] : []),
        ],
        errorRecovery: false,
      },
    });
  try {
    let result: ReturnType<typeof transformSource>;
    try {
      result = transformSource('decorators');
    } catch (cause) {
      if (
        !typescript ||
        !(cause instanceof SyntaxError) ||
        !('code' in cause) ||
        cause.code !== 'BABEL_PARSE_ERROR'
      )
        throw cause;
      result = transformSource('decorators-legacy');
    }
    return result && analysis?.relevant
      ? {
          code: result.code ?? '',
          map: result.map ? JSON.stringify(result.map) : null,
          keywords: analysis.keywords,
          forwarded: analysis.forwarded,
          runtimeKeywords: runtime,
          objectChecks: analysis.objectChecks,
        }
      : null;
  } catch (cause) {
    throw sourceError(cause, id);
  }
};
// Escapes can spell the tilde without leaving a literal "~keywords".
export const keywordCandidate =
  /~(?:k|['"\x60\\])|\\(?:x7[eE]|u007[eE]|u\{0*7[eE]\}|176)/;

export const transformAotSource = (
  code: string,
  id: string,
  aotRoute: typeof keywordRoute,
) =>
  keywordCandidate.test(code)
    ? compile(code, id, true, { checkObjects: true, aotRoute })
    : null;

export const transformWithBindings = (
  code: string,
  id: string,
  bindingRoute?: typeof keywordRoute,
  groupRoute: typeof keywordGroupRoute = keywordGroupRoute,
  template?: VueTemplateBindings,
): BindingTransformResult | null =>
  template || keywordCandidate.test(code)
    ? compile(code, id, true, {
        checkObjects: true,
        groupRoute,
        ...(bindingRoute && { bindingRoute }),
        ...(template && {
          prepare: prepareVueBindings(
            template.bindings,
            template.separateModule,
          ),
        }),
      })
    : null;
export const transformCode = (
  code: string,
  id: string,
): TransformResult | null => {
  if (!keywordCandidate.test(code)) return null;
  const result = compile(code, id, true);
  return (
    result && { code: result.code, map: result.map, keywords: result.keywords }
  );
};
export const transformDevelopmentCode = (
  code: string,
  id: string,
  template?: VueTemplateBindings,
): BindingTransformResult | null =>
  template || keywordCandidate.test(code)
    ? compile(code, id, true, {
        preserveBindings: true,
        checkObjects: true,
        ...(template && {
          prepare: prepareVueBindings(
            template.bindings,
            template.separateModule,
          ),
        }),
      })
    : null;
export const extractKeywords = (code: string, id: string): KeywordSet | null =>
  compile(code, id, false)?.keywords ?? null;

export const extractSourceKeywords = async (
  code: string,
  id: string,
  published = false,
): Promise<KeywordSet> => {
  if (!published && !keywordCandidate.test(code)) return emptyKeywords();
  return compile(code, id, false, { published })?.keywords ?? emptyKeywords();
};

export const extractTemplateImports = (
  code: string,
  id: string,
  inherited: readonly KeywordImportBinding[] = [],
): {
  keywords: KeywordSet;
  statements: string[];
  bindings: Map<string, KeywordImportBinding>;
  declarations: KeywordImportBinding[];
} => {
  const statements: string[] = [];
  const bindings = new Map<string, KeywordImportBinding>();
  const declarations: KeywordImportBinding[] = [];
  const inheritedNodes = new Set<t.ImportDeclaration>();
  const prepare = (program: NodePath<t.Program>): void => {
    for (const binding of inherited) {
      if (program.scope.hasOwnBinding(binding.local)) continue;
      const local = t.identifier(binding.local);
      const specifier =
        binding.imported === null
          ? t.importNamespaceSpecifier(local)
          : t.importSpecifier(local, t.stringLiteral(binding.imported));
      const imported = t.importDeclaration(
        [specifier],
        t.stringLiteral(binding.source),
      );
      if (binding.typeOnly) imported.importKind = 'type';
      inheritedNodes.add(imported);
      program.unshiftContainer('body', imported);
    }
    if (inheritedNodes.size) program.scope.crawl();
  };
  const result =
    inherited.length || keywordCandidate.test(code)
      ? compile(code, id, false, {
          ...(inherited.length && { prepare }),
          onImport(node) {
            if (inheritedNodes.has(node)) return;
            let hasValues = false;
            for (const specifier of node.specifiers) {
              const binding: KeywordImportBinding = {
                source: node.source.value,
                local: specifier.local.name,
                imported: t.isImportNamespaceSpecifier(specifier)
                  ? null
                  : t.isImportDefaultSpecifier(specifier)
                    ? 'default'
                    : t.isIdentifier(specifier.imported)
                      ? specifier.imported.name
                      : specifier.imported.value,
                typeOnly:
                  node.importKind === 'type' ||
                  (t.isImportSpecifier(specifier) &&
                    specifier.importKind === 'type'),
              };
              declarations.push(binding);
              if (!binding.typeOnly) {
                hasValues = true;
                bindings.set(binding.local, binding);
              }
            }
            if (hasValues) statements.push(code.slice(node.start!, node.end!));
          },
        })
      : null;
  return {
    keywords: result?.keywords ?? emptyKeywords(),
    statements,
    bindings,
    declarations,
  };
};
