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
import { TOKEN_INITIAL_ALPHABET } from './constants.js';
import {
  type DiagnosticCode,
  KeywordError,
  sourceError,
} from './diagnostics.js';
import {
  containsDeclarationMarker,
  emptyKeywords,
  type KeywordImportBinding,
  KeywordInventory,
  type KeywordSet,
  type Namespace,
  type ObjectKeyword,
  type ObjectPropertyGraph,
} from './model.js';
import {
  developmentRoute,
  groupExportName,
  isKeywordModule,
  keywordGroupRoute,
  keywordRoute,
  parseKeywordModule,
} from './modules.js';
import {
  collectLocalExports,
  collectObjectPropertyChecks,
  isExpressionWrapper,
} from './object-properties.js';
import {
  DECLARATION_FILE,
  JSX_SOURCE_FILE,
  TYPED_SOURCE_FILE,
} from './source-id.js';
import { staticString } from './static-string.js';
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
type Binding = NonNullable<ReturnType<NodePath['scope']['getBinding']>>;
interface Imported {
  readonly declaration: t.ImportDeclaration;
  readonly local: t.Identifier;
  readonly namespace: Namespace;
  readonly keyword?: string;
  readonly typeOnly: boolean;
  readonly ambient: boolean;
}

interface Occurrence {
  readonly path: NodePath;
  readonly imported: Imported;
  readonly key: string;
  readonly kind: 'value' | 'query' | 'type-key' | 'jsx' | 'export';
}

const isRuntime = ({ kind }: Occurrence): boolean =>
  kind !== 'query' && kind !== 'type-key';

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

const indexedTypeKeys = (query: NodePath<t.TSTypeQuery>) => {
  const index = query.parentPath;
  if (!index.isTSIndexedAccessType() || index.node.objectType !== query.node)
    return undefined;
  const types = [index.node.indexType];
  const keys = new Set<string>();
  while (types.length) {
    const type = types.pop()!;
    if (t.isTSUnionType(type)) {
      for (const member of type.types) types.push(member);
      continue;
    }
    const key = t.isTSLiteralType(type)
      ? staticString(type.literal)
      : undefined;
    if (key === undefined) return undefined;
    keys.add(key);
  }
  return { path: index, keys: [...keys] };
};

const typeSpace = (path: NodePath): boolean => {
  let current = path;
  while (current.parentPath) {
    const parent = current.parentPath;
    if (parent.isTSTypeQuery()) return false;
    if (
      parent.isExportSpecifier({ exportKind: 'type' }) ||
      parent.isExportNamedDeclaration({ exportKind: 'type' })
    )
      return true;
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
      (current.key === 'expression' && isExpressionWrapper(parent)) ||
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

const isTypePropertyKey = (path: NodePath): boolean => {
  let current = path;
  while (current.parentPath) {
    const parent = current.parentPath;
    if (current.key === 'key')
      return (
        parent.isTSPropertySignature() ||
        parent.isTSMethodSignature() ||
        parent.isTSDeclareMethod() ||
        ('declare' in parent.node && parent.node.declare === true) ||
        ('abstract' in parent.node && parent.node.abstract === true)
      );
    if (!parent.isExpression()) return false;
    current = parent;
  }
  return false;
};

const analyze = (
  program: NodePath<t.Program>,
  file: string,
  published = false,
  collectProperties = false,
  literal?: KeywordLiteral,
) => {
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
  const forwarded: [string, ObjectKeyword][] = [];
  const objectKeywords = new Map<t.Node, ObjectKeyword>();
  const objects: NodePath<t.ObjectExpression>[] = [];
  let hasDirectEval = false;
  const classes: NodePath<t.ClassBody>[] = [];
  let relevant = false;
  const occurrence = (
    path: NodePath,
    imported: Imported,
    key: string,
    kind: Occurrence['kind'],
  ): void => {
    if (kind === 'jsx' && path.parentPath?.isJSXMemberExpression())
      fail(
        path,
        file,
        'UNSUPPORTED_SYNTAX',
        'A keyword string cannot be the object of a nested JSX member.',
      );
    inventory.add(imported.namespace, key);
    if (
      (literal || !imported.typeOnly) &&
      !imported.ambient &&
      !seen.has(path.node)
    ) {
      seen.add(path.node);
      occurrences.push({ path, imported, key, kind });
      if (
        kind === 'export' &&
        imported.namespace !== 'raw' &&
        path.parentPath?.isExportSpecifier()
      ) {
        const name = path.parentPath.node.exported;
        forwarded.push([
          t.isIdentifier(name) ? name.name : name.value,
          { namespace: imported.namespace, key },
        ]);
      }
      if (
        collectProperties &&
        kind === 'value' &&
        imported.namespace !== 'raw'
      ) {
        const binding: ObjectKeyword = { namespace: imported.namespace, key };
        objectKeywords.set(path.node, binding);
      }
    }
  };
  const statements = program.get('body');
  for (const statement of statements) {
    if (statement.isTSModuleDeclaration()) {
      const body = statement.get('body');
      if (body.isTSModuleBlock())
        for (const member of body.get('body')) statements.push(member);
      continue;
    }
    const ambient = statement.parentPath.isTSModuleBlock();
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
      if (!ambient) imports.push(statement);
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
          local: specifier.node.local,
          namespace: route.namespace,
          ...(key !== undefined ? { keyword: key } : {}),
          typeOnly,
          ambient,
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
        if (
          !ambient &&
          route.namespace !== 'raw' &&
          statement.node.exportKind !== 'type' &&
          specifier.exportKind !== 'type'
        ) {
          const name = specifier.exported;
          forwarded.push([
            t.isIdentifier(name) ? name.name : name.value,
            { namespace: route.namespace, key: route.keyword ?? key },
          ]);
        }
      }
      if (!ambient)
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
  const readReference = (
    reference: NodePath,
    binding: Binding,
    imported: Imported,
  ): void => {
    const parent = reference.parentPath;
    if (!parent) return;
    if (
      reference.key === 'id' &&
      (parent.isTSInterfaceDeclaration() || parent.isTSTypeAliasDeclaration())
    )
      return;
    if (
      parent.isTSTypeQuery() ||
      (parent.isTSQualifiedName() && parent.parentPath.isTSTypeQuery())
    )
      return;
    if (typeSpace(reference)) {
      retainedTypes.add(binding.identifier);
      return;
    }
    const typeKey = isTypePropertyKey(reference);
    if (imported.typeOnly && !typeKey)
      fail(
        reference,
        file,
        'UNSUPPORTED_SYNTAX',
        'A type-only keyword import cannot be used at runtime.',
      );
    assertRead(reference, file);
    if (imported.keyword !== undefined) {
      let kind: Occurrence['kind'] = typeKey ? 'type-key' : 'value';
      if (parent.isExportSpecifier()) kind = 'export';
      else if (reference.isJSXIdentifier()) kind = 'jsx';
      occurrence(reference, imported, imported.keyword, kind);
    } else if (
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
      occurrence(parent, imported, key, typeKey ? 'type-key' : 'value');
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
  };

  for (const [binding, imported] of bindings)
    for (const reference of binding.referencePaths)
      readReference(reference, binding, imported);

  // Babel omits some wrapped assignment targets from binding.referencePaths.
  const checkTarget = (path: NodePath): void => {
    if (path.isMemberExpression()) {
      const object = path.get('object');
      if (!object.isIdentifier()) return;
      const binding = object.scope.getBinding(object.node.name);
      const imported = binding && bindings.get(binding);
      if (imported && imported.keyword === undefined) assertRead(path, file);
    } else if (path.isIdentifier()) {
      const binding = path.scope.getBinding(path.node.name);
      if (binding && bindings.has(binding)) assertRead(path, file);
    }
  };

  const readComputedTypeKey = (
    path: NodePath<t.TSPropertySignature | t.TSMethodSignature>,
  ): void => {
    if (!path.node.computed) return;
    const read = (reference: NodePath<t.Identifier | t.JSXIdentifier>) => {
      const binding = reference.scope.getBinding(reference.node.name);
      const imported = binding && bindings.get(binding);
      if (binding && imported) readReference(reference, binding, imported);
    };
    // Babel's scope collector skips TSTypeAnnotation subtrees.
    const key = path.get('key');
    if (key.isReferencedIdentifier()) read(key);
    else key.traverse({ ReferencedIdentifier: read });
  };

  const inlineQuery = (
    path: NodePath,
    namespace: Namespace,
    keys: string[],
  ) => {
    for (const key of keys) inventory.add(namespace, key);
    if (!literal) return;
    if (!keys.length)
      fail(
        path,
        file,
        'UNSUPPORTED_SYNTAX',
        'Use a finite set of keyword members in a typed Bun bundle.',
      );
    const types = keys.map((key) =>
      t.tsLiteralType(t.stringLiteral(literal(namespace, key))),
    );
    path.replaceWith(types.length === 1 ? types[0]! : t.tsUnionType(types));
  };

  const validateLiteral = (
    path: NodePath,
    value: string | null | undefined,
  ): void => {
    if (value != null && containsDeclarationMarker(value)) {
      fail(
        path,
        file,
        'UNSAFE_DECLARATION',
        'A producer placeholder was flattened into a published literal. Use an explicit type annotation that preserves the keyword reference.',
      );
    }
  };
  program.traverse({
    'ParenthesizedExpression|TSNonNullExpression|TSAsExpression|TSSatisfiesExpression|TSTypeAssertion'(
      path: NodePath<
        | t.ParenthesizedExpression
        | t.TSNonNullExpression
        | t.TSAsExpression
        | t.TSSatisfiesExpression
        | t.TSTypeAssertion
      >,
    ) {
      checkTarget(path.get('expression'));
    },
    ...(objectKeywords.size && {
      ObjectExpression(path: NodePath<t.ObjectExpression>) {
        objects.push(path);
      },
      ClassBody(path: NodePath<t.ClassBody>) {
        classes.push(path);
      },
    }),
    TSPropertySignature: readComputedTypeKey,
    TSMethodSignature: readComputedTypeKey,
    ...(published && {
      StringLiteral(path: NodePath<t.StringLiteral>) {
        validateLiteral(path, path.node.value);
      },
      TemplateElement(path: NodePath<t.TemplateElement>) {
        validateLiteral(path, path.node.value.cooked);
      },
    }),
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
        const index = indexedTypeKeys(query);
        if (route.keyword !== undefined)
          inlineQuery(query, route.namespace, [route.keyword]);
        else
          inlineQuery(index?.path ?? query, route.namespace, index?.keys ?? []);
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
      inlineQuery(query, route.namespace, [route.keyword ?? name]);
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
        const index = indexedTypeKeys(path);
        if (literal && index)
          inlineQuery(index.path, imported.namespace, index.keys);
        else if (index?.keys.length === 1)
          occurrence(index.path, imported, index.keys[0]!, 'query');
        else {
          retainedTypes.add(binding.identifier);
          for (const key of index?.keys ?? [])
            inventory.add(imported.namespace, key);
        }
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
      if (
        t.isIdentifier(path.node.callee, { name: 'eval' }) &&
        !path.scope.getBinding('eval')
      )
        hasDirectEval = true;
      if (
        !t.isIdentifier(path.node.callee, { name: 'require' }) ||
        path.scope.getBinding('require')
      )
        return;
      const argument = path.node.arguments[0];
      const source =
        argument && t.isNode(argument) ? staticString(argument) : undefined;
      if (source !== undefined && isKeywordModule(source))
        fail(
          path,
          file,
          'UNSUPPORTED_SYNTAX',
          'CommonJS keyword imports are not supported.',
        );
    },
  });
  if (objectKeywords.size)
    collectLocalExports(program, objectKeywords, (name, key) =>
      forwarded.push([name, key]),
    );
  return {
    keywords: inventory.keywords,
    forwarded,
    relevant,
    imports,
    exports,
    occurrences,
    retainedTypes,
    objectChecks: collectObjectPropertyChecks(
      objects,
      classes,
      objectKeywords,
      staticString,
      file,
      hasDirectEval,
    ),
  };
};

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

type KeywordLiteral = (namespace: Namespace, key: string) => string;

// Bun checks the original TypeScript separately from the JS linker. Give both
// passes the same lexical bindings, including names used only in type space.
const lowerTypedBindings = (
  program: NodePath<t.Program>,
  current: ReturnType<typeof analyze>,
  literal: KeywordLiteral,
) => {
  if (current.retainedTypes.size)
    throw new KeywordError(
      'UNSUPPORTED_SYNTAX',
      'Use explicit keyword members in a typed Bun bundle.',
    );
  const declarations: t.VariableDeclaration[] = [];
  const names = new Map<string, t.Identifier>();
  const binding = (namespace: Namespace, key: string) => {
    const value = literal(namespace, key);
    let id = names.get(value);
    if (!id) {
      id = program.scope.generateUidIdentifier('v');
      names.set(value, id);
      declarations.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(id, t.stringLiteral(value)),
        ]),
      );
    }
    return t.cloneNode(id);
  };
  for (const { path, imported, key, kind } of current.occurrences) {
    const ns = imported.namespace;
    const replacement =
      kind === 'query'
        ? t.tsLiteralType(t.stringLiteral(literal(ns, key)))
        : kind === 'type-key'
          ? t.stringLiteral(literal(ns, key))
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
  readonly literal?: KeywordLiteral;
  readonly dependency?: (specifier: string) => void;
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
        const dependency = context.dependency;
        if (dependency)
          program.traverse({
            ImportDeclaration({ node }) {
              dependency(node.source.value);
            },
            ExportNamedDeclaration({ node }) {
              if (node.source) dependency(node.source.value);
            },
            ExportAllDeclaration({ node }) {
              dependency(node.source.value);
            },
            TSImportType({ node }) {
              dependency(node.source.value);
            },
            ImportExpression({ node }) {
              if (t.isStringLiteral(node.source)) dependency(node.source.value);
            },
          });
        const current = analyze(
          program,
          id,
          context.published,
          context.checkObjects,
          context.literal,
        );
        analysis = current;
        if (context.onImport)
          for (const path of current.imports)
            if (path.parentPath.isProgram()) context.onImport(path.node);
        if (!current.relevant) return;
        if (transform || dependency) runtime = runtimeKeywords(current);
        if (!transform) return;
        if (context.literal) {
          lowerTypedBindings(program, current, context.literal);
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

export const inspectTypedSource = (
  code: string,
  id: string,
  dependency: (specifier: string) => void,
) => compile(code, id, false, { checkObjects: true, dependency });

export const emitTypedSource = (
  code: string,
  id: string,
  literal: KeywordLiteral,
) => compile(code, id, true, { literal })!.code;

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
