/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  type NodePath,
  type PluginObject,
  types as t,
  transformSync,
} from '@babel/core';
import {
  type DiagnosticCode,
  KeywordError,
  sourceError,
} from './diagnostics.js';
import {
  emptyKeywords,
  KeywordInventory,
  type KeywordSet,
  limits,
  mergeKeywords,
  type Namespace,
  producerMarker,
} from './model.js';
import {
  developmentRoute,
  isKeywordModule,
  keywordRoute,
  parseKeywordModule,
} from './modules.js';

export type { KeywordSet } from './model.js';

export interface TransformResult {
  readonly code: string;
  readonly map: string | null;
  readonly keywords: KeywordSet;
}
type Binding = NonNullable<ReturnType<NodePath['scope']['getBinding']>>;
interface Imported {
  readonly declaration: t.ImportDeclaration;
  readonly namespace: Namespace;
  readonly keyword?: string;
  readonly typeOnly: boolean;
}

interface Occurrence {
  readonly path: NodePath;
  readonly imported: Imported;
  readonly key: string;
  readonly kind: 'value' | 'query' | 'jsx';
}

function fail(
  path: NodePath,
  file: string,
  code: DiagnosticCode,
  message: string,
): never {
  const start = path.node.loc?.start;
  throw new KeywordError(code, message, {
    location: {
      file,
      ...(start ? { line: start.line, column: start.column } : {}),
    },
    frame: path.buildCodeFrameError(message).message,
  });
}

const staticString = (node: t.Node, depth = 0): string | undefined => {
  if (depth > limits.staticDepth) return undefined;
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && !node.expressions.length)
    return node.quasis[0]?.value.cooked ?? undefined;
  if (t.isBinaryExpression(node, { operator: '+' })) {
    const a = staticString(node.left, depth + 1),
      b = staticString(node.right, depth + 1);
    if (
      a !== undefined &&
      b !== undefined &&
      a.length + b.length <= limits.keywordUnits
    )
      return a + b;
  }
  return undefined;
};

const typeSpace = (path: NodePath): boolean => {
  let current = path;
  while (current.parentPath) {
    const parent = current.parentPath;
    if (parent.isTSTypeQuery()) return false;
    if (
      'computed' in parent.node &&
      parent.node.computed &&
      (current.key === 'key' || current.key === 'property')
    )
      return false;
    if (parent.isTSType()) return true;
    if (parent.isExpression() || parent.isStatement()) return false;
    current = parent;
  }
  return false;
};

const assertRead = (path: NodePath, file: string): void => {
  let current = path;
  while (current.parentPath) {
    const parent = current.parentPath;
    if (
      (parent.isAssignmentExpression() && current.key === 'left') ||
      parent.isUpdateExpression() ||
      parent.isUnaryExpression({ operator: 'delete' }) ||
      ((parent.isForInStatement() || parent.isForOfStatement()) &&
        current.key === 'left')
    )
      fail(path, file, 'KEYWORD_WRITE', 'Keyword bindings are read-only.');
    if (
      parent.isObjectPattern() ||
      parent.isArrayPattern() ||
      parent.isRestElement() ||
      (parent.isAssignmentPattern() && current.key === 'left') ||
      (parent.isObjectProperty() && current.key === 'value')
    ) {
      current = parent;
      continue;
    }
    break;
  }
};

const analyze = (program: NodePath<t.Program>, file: string) => {
  const inventory = new KeywordInventory(),
    bindings = new Map<Binding, Imported>(),
    occurrences: Occurrence[] = [],
    imports: NodePath<t.ImportDeclaration>[] = [],
    retainedTypes = new Set<t.Identifier>(),
    exports: {
      path: NodePath<t.ExportNamedDeclaration>;
      namespace: Namespace;
      keyword?: string;
    }[] = [],
    seen = new Set<t.Node>();
  let relevant = false;
  const occurrence = (
    path: NodePath,
    imported: Imported,
    key: string,
    kind: Occurrence['kind'],
  ): void => {
    inventory.add(imported.namespace, key);
    if (!imported.typeOnly && !seen.has(path.node)) {
      seen.add(path.node);
      occurrences.push({ path, imported, key, kind });
    }
  };
  for (const statement of program.get('body')) {
    if (statement.isImportDeclaration()) {
      const route = parseKeywordModule(statement.node.source.value);
      if (!route) continue;
      relevant = true;
      if (
        !statement.node.specifiers.length ||
        statement.node.attributes?.length ||
        statement.node.phase
      )
        fail(
          statement,
          file,
          'UNSUPPORTED_SYNTAX',
          'Keyword imports require bindings and do not accept attributes or phases.',
        );
      imports.push(statement);
      for (const specifier of statement.get('specifiers')) {
        let key: string | undefined;
        const typeOnly =
          statement.node.importKind === 'type' ||
          (specifier.isImportSpecifier() &&
            specifier.node.importKind === 'type');
        if (specifier.isImportDefaultSpecifier())
          key = route.keyword ?? 'default';
        else if (specifier.isImportSpecifier()) {
          const name = specifier.node.imported;
          key = t.isIdentifier(name) ? name.name : name.value;
          if (route.keyword !== undefined) {
            if (key !== 'default')
              fail(
                specifier,
                file,
                'UNSUPPORTED_SYNTAX',
                'A deferred route exports only its default value.',
              );
            key = route.keyword;
          }
        } else if (route.keyword !== undefined)
          fail(
            specifier,
            file,
            'UNSUPPORTED_SYNTAX',
            'A deferred route cannot be imported as a namespace.',
          );
        if (key !== undefined) inventory.add(route.namespace, key);
        const binding = statement.scope.getBinding(specifier.node.local.name);
        if (!binding)
          fail(
            specifier,
            file,
            'UNSUPPORTED_SYNTAX',
            'Cannot resolve keyword binding.',
          );
        if (binding.constantViolations.length)
          fail(
            specifier,
            file,
            'KEYWORD_WRITE',
            'Keyword bindings are read-only.',
          );
        bindings.set(binding, {
          declaration: statement.node,
          namespace: route.namespace,
          ...(key !== undefined ? { keyword: key } : {}),
          typeOnly,
        });
      }
    } else if (statement.isExportNamedDeclaration() && statement.node.source) {
      const route = parseKeywordModule(statement.node.source.value);
      if (!route) continue;
      relevant = true;
      if (
        !statement.node.specifiers.length ||
        statement.node.attributes?.length
      )
        fail(
          statement,
          file,
          'UNSUPPORTED_SYNTAX',
          'Export explicit keyword bindings without attributes.',
        );
      for (const specifier of statement.node.specifiers) {
        if (!t.isExportSpecifier(specifier))
          fail(
            statement,
            file,
            'UNSUPPORTED_SYNTAX',
            'Namespace exports are not supported.',
          );
        const local = specifier.local as t.Identifier | t.StringLiteral,
          key = t.isIdentifier(local) ? local.name : local.value;
        if (route.keyword !== undefined && key !== 'default')
          fail(
            statement,
            file,
            'UNSUPPORTED_SYNTAX',
            'A deferred route exports only its default value.',
          );
        inventory.add(route.namespace, route.keyword ?? key);
      }
      exports.push({
        path: statement,
        namespace: route.namespace,
        ...(route.keyword !== undefined ? { keyword: route.keyword } : {}),
      });
    } else if (
      statement.isExportAllDeclaration() &&
      isKeywordModule(statement.node.source.value)
    )
      fail(
        statement,
        file,
        'UNSUPPORTED_SYNTAX',
        'Export an explicit set of keyword bindings.',
      );
  }
  for (const [binding, imported] of bindings)
    for (const reference of binding.referencePaths) {
      const parent = reference.parentPath;
      if (!parent) continue;
      if (
        reference.key === 'id' &&
        (parent.isTSInterfaceDeclaration() || parent.isTSTypeAliasDeclaration())
      )
        continue;
      if (
        parent.isTSTypeQuery() ||
        (parent.isTSQualifiedName() && parent.parentPath.isTSTypeQuery())
      )
        continue;
      if (typeSpace(reference)) {
        retainedTypes.add(binding.identifier);
        continue;
      }
      if (
        imported.typeOnly &&
        !reference.findParent(
          (p) =>
            p.isTSInterfaceDeclaration() ||
            p.isTSTypeAliasDeclaration() ||
            ('declare' in p.node && p.node.declare === true),
        )
      )
        fail(
          reference,
          file,
          'UNSUPPORTED_SYNTAX',
          'A type-only keyword import cannot be used at runtime.',
        );
      assertRead(reference, file);
      if (imported.keyword !== undefined)
        occurrence(
          reference,
          imported,
          imported.keyword,
          reference.isJSXIdentifier() ? 'jsx' : 'value',
        );
      else if (
        parent.isMemberExpression() &&
        parent.node.object === reference.node
      ) {
        assertRead(parent, file);
        const property = parent.node.property;
        const key = parent.node.computed
          ? staticString(property)
          : t.isIdentifier(property)
            ? property.name
            : undefined;
        if (key === undefined)
          fail(
            parent,
            file,
            'UNSUPPORTED_SYNTAX',
            'Use a literal key, static template, or literal-only concatenation.',
          );
        occurrence(parent, imported, key, 'value');
      } else if (
        parent.isJSXMemberExpression() &&
        parent.node.object === reference.node
      )
        occurrence(parent, imported, parent.node.property.name, 'jsx');
      else
        fail(
          reference,
          file,
          'UNSUPPORTED_SYNTAX',
          'Keyword namespaces cannot escape static accesses.',
        );
    }
  program.traverse({
    TSExternalModuleReference(path) {
      if (isKeywordModule(path.node.expression.value))
        fail(
          path,
          file,
          'UNSUPPORTED_SYNTAX',
          'TypeScript import-equals keyword bindings are not supported. Use an ESM import.',
        );
    },
    TSImportType(path) {
      const route = parseKeywordModule(path.node.source.value);
      if (!route) return;
      relevant = true;
      const query = path.parentPath;
      if (
        query.isTSTypeQuery() &&
        !path.node.qualifier &&
        !path.node.options &&
        !path.node.typeArguments
      ) {
        if (route.keyword !== undefined)
          inventory.add(route.namespace, route.keyword);
        return;
      }
      if (
        !query.isTSTypeQuery() ||
        !t.isIdentifier(path.node.qualifier) ||
        path.node.options ||
        path.node.typeArguments
      )
        fail(
          path,
          file,
          'UNSUPPORTED_SYNTAX',
          'Use typeof import(module).keyword for an inline keyword type query.',
        );
      const name = path.node.qualifier.name;
      if (route.keyword !== undefined && name !== 'default')
        fail(
          path,
          file,
          'UNSUPPORTED_SYNTAX',
          'A deferred route exports only its default value.',
        );
      inventory.add(route.namespace, route.keyword ?? name);
    },
    TSTypeQuery(path) {
      const expr = path.node.exprName,
        name = t.isIdentifier(expr)
          ? expr.name
          : t.isTSQualifiedName(expr) && t.isIdentifier(expr.left)
            ? expr.left.name
            : undefined;
      if (name === undefined) return;
      const binding = path.scope.getBinding(name),
        imported = binding && bindings.get(binding);
      if (!binding || !imported) return;
      if (imported.keyword !== undefined) {
        if (!t.isIdentifier(expr))
          fail(
            path,
            file,
            'UNSUPPORTED_SYNTAX',
            'Use a direct keyword type query.',
          );
        occurrence(path, imported, imported.keyword, 'query');
      } else if (t.isTSQualifiedName(expr))
        occurrence(path, imported, expr.right.name, 'query');
      else {
        const parent = path.parentPath,
          key =
            parent.isTSIndexedAccessType() &&
            parent.node.objectType === path.node &&
            t.isTSLiteralType(parent.node.indexType)
              ? staticString(parent.node.indexType.literal)
              : undefined;
        if (key === undefined) retainedTypes.add(binding.identifier);
        else occurrence(parent, imported, key, 'query');
      }
    },
    ImportExpression(path) {
      const source = staticString(path.node.source);
      if (source !== undefined && isKeywordModule(source))
        fail(
          path,
          file,
          'UNSUPPORTED_SYNTAX',
          'Dynamic keyword imports are not supported.',
        );
    },
    CallExpression(path) {
      const argument = path.node.arguments[0];
      const source =
        argument && t.isNode(argument) ? staticString(argument) : undefined;
      if (
        t.isIdentifier(path.node.callee, { name: 'require' }) &&
        !path.scope.getBinding('require') &&
        source !== undefined &&
        isKeywordModule(source)
      )
        fail(
          path,
          file,
          'UNSUPPORTED_SYNTAX',
          'CommonJS keyword imports are not supported.',
        );
    },
  });
  return {
    keywords: inventory.keywords,
    relevant,
    imports,
    exports,
    occurrences,
    retainedTypes,
  };
};

const atSource = <T extends t.Node>(replacement: T, original: t.Node): T => {
  if (original.loc) replacement.loc = original.loc;
  return replacement;
};

const preserveDevelopmentBindings = ({
  imports,
  exports,
  occurrences,
}: ReturnType<typeof analyze>): void => {
  const runtimeKeys = new Map<t.ImportDeclaration, Set<string>>();
  for (const { node } of imports) {
    if (node.importKind === 'type') continue;
    const keys = new Set<string>();
    let hasValue = false;
    for (const specifier of node.specifiers) {
      if (t.isImportSpecifier(specifier)) {
        if (specifier.importKind === 'type') continue;
        const name = specifier.imported;
        keys.add(t.isIdentifier(name) ? name.name : name.value);
      } else if (t.isImportDefaultSpecifier(specifier)) keys.add('default');
      hasValue = true;
    }
    if (hasValue) runtimeKeys.set(node, keys);
  }
  for (const { imported, key, kind } of occurrences) {
    if (kind !== 'query') runtimeKeys.get(imported.declaration)?.add(key);
  }
  for (const { node } of imports) {
    const keys = runtimeKeys.get(node);
    if (!keys) continue;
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
      const local = specifier.local as t.Identifier | t.StringLiteral;
      return [t.isIdentifier(local) ? local.name : local.value];
    });
    if (keys.length) {
      node.source = atSource(
        t.stringLiteral(developmentRoute(namespace, keys)),
        node.source,
      );
    }
  }
};

interface AnalysisContext {
  readonly inherited?: readonly t.ImportDeclaration[];
  readonly captureImports?: (imports: readonly t.ImportDeclaration[]) => void;
  readonly typescript?: boolean;
  readonly published?: boolean;
  readonly preserveBindings?: boolean;
  readonly bindingRoute?: typeof keywordRoute;
}

const compile = (
  code: string,
  id: string,
  transform: boolean,
  context: AnalysisContext = {},
): TransformResult | null => {
  if (typeof code !== 'string' || typeof id !== 'string' || !id.length)
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected source text and a source filename.',
    );
  if (Buffer.byteLength(code) > limits.sourceBytes)
    throw new KeywordError('INPUT_LIMIT', 'Source exceeds the byte limit.');
  if (id.length > limits.pathUnits)
    throw new KeywordError(
      'INPUT_LIMIT',
      'Source identity exceeds the text limit.',
    );
  let analysis: ReturnType<typeof analyze> | undefined;
  const validateLiteral = (
    path: NodePath,
    value: string | null | undefined,
  ): void => {
    if (context.published && value?.includes(producerMarker)) {
      fail(
        path,
        id,
        'UNSAFE_DECLARATION',
        'A producer placeholder was flattened into a published literal. Use an explicit type annotation that preserves the keyword reference.',
      );
    }
  };
  const plugin: PluginObject = {
    visitor: {
      StringLiteral(path) {
        validateLiteral(path, path.node.value);
      },
      TemplateElement(path) {
        validateLiteral(path, path.node.value.cooked);
      },
      Program(program) {
        // Svelte's instance script inherits module bindings, with its own lexical shadowing.
        // Synthesize only missing keyword imports for analysis of the original script.
        for (const declaration of context.inherited ?? []) {
          const specifiers = declaration.specifiers.filter(
            (specifier) => !program.scope.hasOwnBinding(specifier.local.name),
          );
          if (!specifiers.length) continue;
          const inherited = t.cloneNode(declaration);
          inherited.specifiers = specifiers.map((specifier) =>
            t.cloneNode(specifier),
          );
          program.unshiftContainer('body', inherited);
        }
        if (context.inherited?.length) program.scope.crawl();
        const current = analyze(program, id);
        analysis = current;
        context.captureImports?.(
          current.imports.map((path) => t.cloneNode(path.node)),
        );
        if (!transform || !current.relevant) return;
        if (context.preserveBindings) {
          preserveDevelopmentBindings(current);
          return;
        }
        const identifiers = new Map<string, t.Identifier>(),
          declarations: t.ImportDeclaration[] = [];
        const routeFor = context.bindingRoute ?? keywordRoute;
        const identifier = (ns: Namespace, key: string): t.Identifier => {
          const route = routeFor(ns, key);
          let value = identifiers.get(route);
          if (!value) {
            value = program.scope.generateUidIdentifier('v');
            identifiers.set(route, value);
            declarations.push(
              t.importDeclaration(
                [t.importDefaultSpecifier(value)],
                t.stringLiteral(route),
              ),
            );
          }
          return t.cloneNode(value);
        };
        for (const occurrence of current.occurrences) {
          const value = identifier(
            occurrence.imported.namespace,
            occurrence.key,
          );
          const replacement =
            occurrence.kind === 'jsx'
              ? t.jsxIdentifier(value.name)
              : occurrence.kind === 'query'
                ? t.tsTypeQuery(value)
                : value;
          occurrence.path.replaceWith(
            atSource(replacement, occurrence.path.node),
          );
        }
        for (const group of current.exports) {
          if (group.path.node.exportKind === 'type') continue;
          const replacements: t.ExportNamedDeclaration[] = [];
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
              const local = specifier.local as t.Identifier | t.StringLiteral,
                key =
                  group.keyword ??
                  (t.isIdentifier(local) ? local.name : local.value);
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
          group.path.replaceWithMultiple(replacements);
        }
        for (const declaration of current.imports) {
          if (declaration.node.importKind === 'type') continue;
          const retained = declaration.node.specifiers.filter(
            (s) =>
              (t.isImportSpecifier(s) && s.importKind === 'type') ||
              current.retainedTypes.has(s.local),
          );
          if (retained.length) {
            declaration.node.specifiers = retained;
            declaration.node.importKind = 'type';
            for (const specifier of retained)
              if (t.isImportSpecifier(specifier))
                specifier.importKind = 'value';
          } else declaration.remove();
        }
        program.unshiftContainer('body', declarations);
      },
    },
  };
  try {
    const result = transformSync(code, {
      filename: id,
      babelrc: false,
      configFile: false,
      sourceMaps: transform,
      ast: false,
      code: transform,
      plugins: [() => plugin],
      parserOpts: {
        sourceType: /\.cjs$/.test(id) ? 'commonjs' : 'unambiguous',
        plugins: [
          context.typescript || /\.[cm]?tsx?$/.test(id)
            ? 'decorators-legacy'
            : 'decorators',
          'decoratorAutoAccessors',
          ...(context.typescript || /\.[cm]?tsx?$/.test(id)
            ? ['typescript' as const]
            : []),
          ...(/\.[jt]sx$/.test(id) ? ['jsx' as const] : []),
        ],
        errorRecovery: false,
      },
    });
    return result && analysis?.relevant
      ? {
          code: result.code ?? '',
          map: result.map ? JSON.stringify(result.map) : null,
          keywords: analysis.keywords,
        }
      : null;
  } catch (cause) {
    throw sourceError(cause, id);
  }
};
// Escapes can spell the tilde without leaving a literal "~keywords".
export const keywordCandidate =
  /~(?:k|['"\x60\\])|\\(?:x7[eE]|u007[eE]|u\{0*7[eE]\}|176)/;

export const transformWithBindings = (
  code: string,
  id: string,
  bindingRoute?: typeof keywordRoute,
): TransformResult | null =>
  keywordCandidate.test(code)
    ? compile(code, id, true, bindingRoute ? { bindingRoute } : {})
    : null;
export const transformCode = (
  code: string,
  id: string,
): TransformResult | null => transformWithBindings(code, id);
export const transformDevelopmentCode = (
  code: string,
  id: string,
): TransformResult | null =>
  keywordCandidate.test(code)
    ? compile(code, id, true, { preserveBindings: true })
    : null;
export const extractKeywords = (code: string, id: string): KeywordSet | null =>
  compile(code, id, false)?.keywords ?? null;

export const preprocessForExtract = async (
  code: string,
  id: string,
): Promise<string | null> => {
  if (!id.endsWith('.svelte')) return code;
  try {
    const { compile } = await import('svelte/compiler');
    return compile(code, { filename: id }).js.code;
  } catch (cause) {
    throw sourceError(cause, id);
  }
};

/** Inventory both original Svelte scripts (including erased types) and compiled template uses. */
export const extractSourceKeywords = async (
  code: string,
  id: string,
  published = false,
  compileTemplate = true,
): Promise<KeywordSet> => {
  if (!published && !keywordCandidate.test(code)) return emptyKeywords();
  if (!id.endsWith('.svelte'))
    return compile(code, id, false, { published })?.keywords ?? emptyKeywords();
  try {
    const { parse, compile: compileComponent } = await import(
      'svelte/compiler'
    );
    const component = parse(code, { modern: true });
    const sets: KeywordSet[] = [];
    let inherited: readonly t.ImportDeclaration[] = [];
    for (const script of [component.module, component.instance]) {
      if (!script) continue;
      const start =
        'start' in script.content ? script.content.start : undefined;
      const end = 'end' in script.content ? script.content.end : undefined;
      if (typeof start !== 'number' || typeof end !== 'number')
        throw new KeywordError(
          'PARSE_ERROR',
          'Svelte did not provide script source ranges.',
        );
      const original =
        code.slice(0, start).replace(/[^\r\n]/g, ' ') + code.slice(start, end);
      const result = compile(original, id, false, {
        typescript: true,
        ...(script === component.instance ? { inherited } : {}),
        ...(script === component.module
          ? {
              captureImports(imports: readonly t.ImportDeclaration[]) {
                inherited = imports;
              },
            }
          : {}),
      });
      if (result) sets.push(result.keywords);
    }
    if (compileTemplate) {
      const generated = compileComponent(code, { filename: id }).js.code;
      const runtime = extractKeywords(generated, `${id}.js`);
      if (runtime) sets.push(runtime);
    }
    return mergeKeywords(sets);
  } catch (cause) {
    throw sourceError(cause, id);
  }
};
