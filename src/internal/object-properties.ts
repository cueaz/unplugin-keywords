/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type NodePath, types as t } from '@babel/core';
import type { ObjectKeyword, ObjectPropertyGraph } from './model.js';

export const isExpressionWrapper = (path: NodePath): boolean =>
  path.isParenthesizedExpression() ||
  path.isTSAsExpression() ||
  path.isTSSatisfiesExpression() ||
  path.isTSTypeAssertion() ||
  path.isTSNonNullExpression();

const unwrap = (path: NodePath): NodePath => {
  while (isExpressionWrapper(path)) path = path.get('expression') as NodePath;
  return path;
};

const wrappedReference = (path: NodePath): NodePath => {
  while (
    path.parentPath &&
    path.key === 'expression' &&
    isExpressionWrapper(path.parentPath)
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
  const visited = new Set<t.Identifier>();
  for (;;) {
    const binding = constBinding(expression);
    if (
      !binding?.path.isVariableDeclarator() ||
      visited.has(binding.identifier)
    )
      break;
    visited.add(binding.identifier);
    const value = binding.path.get('init');
    if (!value.node) break;
    expression = unwrap(value);
  }
  return expression;
};

interface ObjectShape {
  node: t.ObjectExpression | t.ClassBody;
  hasGetter: boolean;
  fixed: Set<string>;
  keywords: Set<ObjectKeyword>;
  spreads: Set<ObjectShape>;
  spreadInto: Set<ObjectShape>;
}

const propertyShape = (node: ObjectShape['node']): ObjectShape => ({
  node,
  hasGetter:
    t.isObjectExpression(node) &&
    node.properties.some(
      (member) => t.isObjectMethod(member) && member.kind === 'get',
    ),
  fixed: new Set(),
  keywords: new Set(),
  spreads: new Set(),
  spreadInto: new Set(),
});

export const collectObjectPropertyChecks = (
  objects: readonly NodePath<t.ObjectExpression>[],
  classes: readonly NodePath<t.ClassBody>[],
  keywordKeys: ReadonlyMap<t.Node, ObjectKeyword>,
  staticString: (node: t.Node) => string | undefined,
  file: string,
): ObjectPropertyGraph | undefined => {
  if (!keywordKeys.size) return undefined;

  const spreadBindings = new Map<t.Identifier, boolean>();
  const canOnlySpread = (
    root: NonNullable<ReturnType<typeof constBinding>>,
  ): boolean => {
    const visited = new Set([root]);
    for (const binding of visited) {
      const known = spreadBindings.get(binding.identifier);
      if (known === true) continue;
      if (
        known === false ||
        binding.path.parentPath?.parentPath?.isExportNamedDeclaration() ||
        !binding.referencePaths.every((reference) => {
          const path = wrappedReference(reference);
          const parent = path.parentPath;
          if (path.key === 'argument' && parent?.isSpreadElement())
            return parent.parentPath?.isObjectExpression() === true;
          if (path.key !== 'init' || !parent?.isVariableDeclarator())
            return false;
          const alias = constBinding(parent.get('id'));
          if (!alias) return false;
          visited.add(alias);
          return true;
        })
      ) {
        spreadBindings.set(root.identifier, false);
        return false;
      }
    }
    for (const binding of visited) spreadBindings.set(binding.identifier, true);
    return true;
  };
  const spreadObject = (
    argument: NodePath,
  ): NodePath<t.ObjectExpression> | undefined => {
    let source = unwrap(argument);
    const visited = new Set<t.Identifier>();
    for (;;) {
      if (source.isObjectExpression()) return source;
      const binding = constBinding(source);
      if (
        !binding?.path.isVariableDeclarator() ||
        visited.has(binding.identifier) ||
        !canOnlySpread(binding)
      )
        break;
      visited.add(binding.identifier);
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
    const shape = propertyShape(node);
    shapes.set(node, shape);
    return shape;
  };

  const candidates = new Set<ObjectShape>();
  const propertyKey = (
    shape: ObjectShape,
    keyPath: NodePath,
    computed: boolean,
  ) => {
    const key = computed ? constantExpression(keyPath).node : keyPath.node;
    const keyword = keywordKeys.get(key);
    if (keyword) {
      shape.keywords.add(keyword);
      candidates.add(shape);
      return;
    }
    const name =
      !computed && t.isIdentifier(key) ? key.name : staticString(key);
    // Emitted local and public strings start with an ASCII letter.
    if (name !== undefined && /^[A-Za-z]/.test(name)) shape.fixed.add(name);
  };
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
      propertyKey(shape, property.get('key'), property.node.computed ?? false);
    }
  }
  for (const body of classes) {
    const instance = propertyShape(body.node);
    const statics = propertyShape(body.node);
    for (const member of body.get('body')) {
      if (
        !member.isClassMethod() &&
        !member.isClassProperty() &&
        !member.isClassAccessorProperty()
      )
        continue;
      if (
        member.node.abstract ||
        ('declare' in member.node && member.node.declare)
      )
        continue;
      propertyKey(
        member.node.static ? statics : instance,
        member.get('key'),
        member.node.computed ?? false,
      );
    }
  }

  // Preserve the spread graph rather than expanding the same source per object.
  for (const shape of candidates) {
    for (const source of shape.spreads) candidates.add(source);
    for (const destination of shape.spreadInto) candidates.add(destination);
  }
  const related = [...candidates];
  if (!related.some((shape) => shape.fixed.size)) return undefined;
  const indices = new Map(related.map((shape, index) => [shape, index]));
  return {
    file,
    objects: related.map((shape) => {
      const start = shape.node.loc?.start;
      return {
        fixed: [...shape.fixed],
        keywords: [...shape.keywords],
        spreadInto: [...shape.spreadInto].map((target) => indices.get(target)!),
        ...(start && { line: start.line, column: start.column }),
      };
    }),
  };
};
