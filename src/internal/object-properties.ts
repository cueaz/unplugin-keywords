/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type NodePath, types as t } from '@babel/core';
import { KeywordError } from './diagnostics.js';
import {
  limits,
  type ObjectKeyword,
  type ObjectPropertyCheck,
} from './model.js';

const isWrapper = (path: NodePath) =>
  path.isParenthesizedExpression() ||
  path.isTSAsExpression() ||
  path.isTSSatisfiesExpression() ||
  path.isTSTypeAssertion() ||
  path.isTSNonNullExpression();

const unwrap = (path: NodePath): NodePath => {
  while (isWrapper(path)) path = path.get('expression') as NodePath;
  return path;
};

const wrappedReference = (path: NodePath): NodePath => {
  while (
    path.parentPath &&
    path.key === 'expression' &&
    isWrapper(path.parentPath)
  )
    path = path.parentPath;
  return path;
};

const constBinding = (path: NodePath) => {
  if (!path.isIdentifier()) return;
  const binding = path.scope.getBinding(path.node.name);
  return binding?.kind === 'const' &&
    binding.constant &&
    binding.path.isVariableDeclarator() &&
    binding.path.get('id').isIdentifier()
    ? binding
    : undefined;
};

const constantExpression = (path: NodePath): NodePath => {
  let expression = unwrap(path);
  for (let depth = 0; depth <= limits.staticDepth; depth++) {
    const binding = constBinding(expression);
    if (!binding?.path.isVariableDeclarator()) break;
    const value = binding.path.get('init');
    if (!value.node) break;
    expression = unwrap(value);
  }
  return expression;
};

interface ObjectShape {
  node: t.ObjectExpression;
  hasGetter: boolean;
  fixed: Set<string>;
  keywords: Set<ObjectKeyword>;
  spreads: Set<ObjectShape>;
  spreadInto: Set<ObjectShape>;
}

export const collectObjectPropertyChecks = (
  objects: readonly NodePath<t.ObjectExpression>[],
  keywordKeys: ReadonlyMap<t.Node, ObjectKeyword>,
  staticString: (node: t.Node) => string | undefined,
  file: string,
): ObjectPropertyCheck[] => {
  if (!keywordKeys.size) return [];

  const spreadBindings = new Map<t.Identifier, boolean>();
  const canOnlySpread = (
    binding: NonNullable<ReturnType<typeof constBinding>>,
    depth: number,
  ): boolean => {
    const known = spreadBindings.get(binding.identifier);
    if (known !== undefined) return known;
    if (depth > limits.staticDepth || !binding.path.isVariableDeclarator())
      return false;
    if (binding.path.parentPath?.parentPath?.isExportNamedDeclaration())
      return false;
    spreadBindings.set(binding.identifier, false);
    const safe = binding.referencePaths.every((reference) => {
      const path = wrappedReference(reference);
      const parent = path.parentPath;
      if (path.key === 'argument' && parent?.isSpreadElement())
        return parent.parentPath?.isObjectExpression() === true;
      if (path.key !== 'init' || !parent?.isVariableDeclarator()) return false;
      const alias = constBinding(parent.get('id'));
      return !!alias && canOnlySpread(alias, depth + 1);
    });
    spreadBindings.set(binding.identifier, safe);
    return safe;
  };
  const spreadObject = (
    argument: NodePath,
  ): NodePath<t.ObjectExpression> | undefined => {
    let source = unwrap(argument);
    for (let depth = 0; depth <= limits.staticDepth; depth++) {
      if (source.isObjectExpression()) return source;
      const binding = constBinding(source);
      if (
        !binding?.path.isVariableDeclarator() ||
        !canOnlySpread(binding, depth)
      )
        break;
      const value = binding.path.get('init');
      if (!value.node) break;
      source = unwrap(value);
    }
    return undefined;
  };
  const shapes = new Map<t.ObjectExpression, ObjectShape>();
  const shapeOf = (node: t.ObjectExpression): ObjectShape => {
    const known = shapes.get(node);
    if (known) return known;
    const shape: ObjectShape = {
      node,
      hasGetter: node.properties.some(
        (member) => t.isObjectMethod(member) && member.kind === 'get',
      ),
      fixed: new Set(),
      keywords: new Set(),
      spreads: new Set(),
      spreadInto: new Set(),
    };
    shapes.set(node, shape);
    return shape;
  };

  const candidates = new Set<ObjectShape>();
  for (const object of objects) {
    const shape = shapeOf(object.node);
    for (const property of object.get('properties')) {
      if (property.isSpreadElement()) {
        const source = spreadObject(property.get('argument'));
        if (!source) continue;
        const copied = shapeOf(source.node);
        // Copying a getter can mutate the source before later keys are copied.
        if (copied.hasGetter) continue;
        shape.spreads.add(copied);
        copied.spreadInto.add(shape);
        continue;
      }
      const keyPath = property.get('key');
      const key = property.node.computed
        ? constantExpression(keyPath).node
        : keyPath.node;
      const keyword = keywordKeys.get(key);
      if (keyword) {
        shape.keywords.add(keyword);
        candidates.add(shape);
        continue;
      }
      const name =
        !property.node.computed && t.isIdentifier(key)
          ? key.name
          : staticString(key);
      // Emitted local and public strings start with an ASCII letter.
      if (name !== undefined && /^[A-Za-z]/.test(name)) shape.fixed.add(name);
    }
  }

  // Only objects containing a keyword, directly or through a spread, need checks.
  for (const shape of candidates)
    for (const destination of shape.spreadInto) candidates.add(destination);
  const checks: ObjectPropertyCheck[] = [];
  let examined = 0;
  for (const object of candidates) {
    const nested = new Set([object]);
    const fixed = new Set<string>();
    const keywords = new Map<string, ObjectKeyword>();
    for (const shape of nested) {
      examined += shape.fixed.size + shape.keywords.size + shape.spreads.size;
      if (examined > limits.sourceBytes / 8)
        throw new KeywordError(
          'INPUT_LIMIT',
          'Expanded object properties exceed the analysis limit.',
          { location: { file } },
        );
      for (const name of shape.fixed) fixed.add(name);
      for (const keyword of shape.keywords)
        keywords.set(`${keyword.namespace}:${keyword.key}`, keyword);
      for (const source of shape.spreads) nested.add(source);
    }
    if (!fixed.size || !keywords.size) continue;
    const start = object.node.loc?.start;
    checks.push({
      fixed: [...fixed],
      keywords: [...keywords.values()],
      location: {
        file,
        ...(start && { line: start.line, column: start.column }),
      },
    });
  }
  return checks;
};
