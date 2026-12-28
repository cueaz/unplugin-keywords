/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type NodePath, types as t } from '@babel/core';

import { type DiagnosticCode, KeywordError } from './diagnostics.js';
import {
  containsDeclarationMarker,
  declarationValue,
  KeywordInventory,
  type KeywordSet,
  type Namespace,
  type ObjectKeyword,
  type ObjectPropertyGraph,
} from './model.js';
import { isKeywordModule, parseKeywordModule } from './modules.js';
import {
  collectLocalExports,
  collectObjectPropertyChecks,
  isExpressionWrapper,
} from './object-properties.js';
import { staticString } from './static-string.js';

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

export const isRuntime = ({ kind }: Occurrence): boolean =>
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

interface Analysis {
  keywords: KeywordSet;
  forwarded: [string, ObjectKeyword][];
  relevant: boolean;
  imports: NodePath<t.ImportDeclaration>[];
  exports: {
    path: NodePath<t.ExportNamedDeclaration>;
    namespace: Namespace;
    keyword?: string;
  }[];
  occurrences: Occurrence[];
  retainedTypes: Set<t.Identifier>;
  objectChecks: ObjectPropertyGraph | undefined;
}

export const analyze = (
  program: NodePath<t.Program>,
  file: string,
  {
    published,
    collectProperties,
    aot,
  }: { published: boolean; collectProperties: boolean; aot: boolean },
): Analysis => {
  const inventory = new KeywordInventory(),
    bindings = new Map<Binding, Imported>(),
    occurrences: Occurrence[] = [],
    imports: NodePath<t.ImportDeclaration>[] = [],
    retainedTypes = new Set<t.Identifier>(),
    exports: Analysis['exports'] = [],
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
      (aot || !imported.typeOnly) &&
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
      (parent.isTSImportType() && reference.key === 'qualifier') ||
      (reference.key === 'id' &&
        (parent.isTSInterfaceDeclaration() ||
          parent.isTSTypeAliasDeclaration()))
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
    if (!aot) return;
    if (!keys.length)
      fail(
        path,
        file,
        'UNSUPPORTED_SYNTAX',
        'Use a finite set of keyword members in a typed Bun bundle.',
      );
    const types = keys.map((key) =>
      t.tsLiteralType(t.stringLiteral(declarationValue(namespace, key))),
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
        if (aot && index)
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
