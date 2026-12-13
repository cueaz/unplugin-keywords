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
  hasEffectfulGetter: boolean;
  fixed: Set<string>;
  keywords: Set<ObjectKeyword>;
  spreads: Set<ObjectShape>;
  spreadInto: Set<ObjectShape>;
}

const effectfulGetter = (member: t.ObjectMember | t.SpreadElement): boolean => {
  if (!t.isObjectMethod(member, { kind: 'get' })) return false;
  const [statement] = member.body.body;
  if (!statement) return false;
  if (member.body.body.length !== 1 || !t.isReturnStatement(statement))
    return true;
  const { argument } = statement;
  return (
    argument != null &&
    !t.isStringLiteral(argument) &&
    !t.isNumericLiteral(argument) &&
    !t.isBooleanLiteral(argument) &&
    !t.isBigIntLiteral(argument) &&
    !t.isNullLiteral(argument)
  );
};

const propertyShape = (node: ObjectShape['node']): ObjectShape => ({
  node,
  hasEffectfulGetter:
    t.isObjectExpression(node) && node.properties.some(effectfulGetter),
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

  const objectMethod = (
    call: NodePath<t.CallExpression>,
    name: string,
  ): boolean => {
    const callee = call.get('callee');
    return (
      callee.isMemberExpression() &&
      t.isIdentifier(callee.node.object, { name: 'Object' }) &&
      !callee.scope.getBinding('Object') &&
      (callee.node.computed
        ? staticString(callee.node.property) === name
        : t.isIdentifier(callee.node.property, { name }))
    );
  };
  const frozenLiteral = (path: NodePath) => {
    if (!path.isCallExpression() || !objectMethod(path, 'freeze')) return;
    const [argument, ...rest] = path.get('arguments');
    if (!argument || rest.length) return;
    const literal = unwrap(argument);
    return literal.isObjectExpression() ? literal : undefined;
  };

  const assignmentTargets = new WeakMap<
    t.CallExpression,
    NodePath<t.ObjectExpression>
  >();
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
      if (source.isCallExpression())
        return assignmentTargets.get(source.node) ?? frozenLiteral(source);
      const binding = constBinding(source);
      if (
        !binding?.path.isVariableDeclarator() ||
        visited.has(binding.identifier)
      )
        break;
      visited.add(binding.identifier);
      const value = binding.path.get('init');
      if (!value.node) break;
      source = unwrap(value);
      const frozen = frozenLiteral(source);
      if (frozen) return frozen;
      if (!canOnlySpread(binding)) break;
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
  const linkCopy = (source: ObjectShape, destination: ObjectShape): void => {
    destination.spreads.add(source);
    source.spreadInto.add(destination);
  };
  const fixedName = (key: NodePath, computed: boolean): string | undefined => {
    if (!computed && key.isIdentifier()) return key.node.name;
    if (!key.isBinaryExpression({ operator: '+' }))
      return staticString(key.node);
    const left = staticString(constantExpression(key.get('left')).node);
    const right = staticString(constantExpression(key.get('right')).node);
    return left === undefined || right === undefined ? undefined : left + right;
  };
  const propertyKey = (
    shape: ObjectShape,
    keyPath: NodePath,
    computed: boolean,
  ) => {
    const key = computed ? constantExpression(keyPath) : keyPath;
    const keyword = keywordKeys.get(key.node);
    if (keyword) {
      shape.keywords.add(keyword);
      candidates.add(shape);
      return;
    }
    const name = fixedName(key, computed);
    // Emitted local and public strings start with an ASCII letter.
    if (name !== undefined && /^[A-Za-z]/.test(name)) shape.fixed.add(name);
  };
  const staticAssignProperties = (
    object: NodePath<t.ObjectExpression>,
    target: boolean,
  ): boolean =>
    object.get('properties').every((member) => {
      if (member.isSpreadElement()) return false;
      if (member.isObjectMethod() && member.node.kind !== 'method') {
        if (target || effectfulGetter(member.node)) return false;
      }
      const computed = member.node.computed ?? false;
      const key = member.get('key');
      const expression = computed ? constantExpression(key) : key;
      if (keywordKeys.has(expression.node)) return true;
      const name = fixedName(expression, computed);
      return name !== undefined && name !== '__proto__';
    });

  for (const object of objects) {
    // A fresh literal target and literal sources cannot escape to intervening
    // code. A const with a single use at the call has the same ownership.
    let target = wrappedReference(object);
    if (target.key === 'init' && target.parentPath?.isVariableDeclarator()) {
      if (target.parentPath.parentPath?.parentPath?.isExportNamedDeclaration())
        continue;
      const binding = constBinding(target.parentPath.get('id'));
      if (binding?.referencePaths.length !== 1) continue;
      target = wrappedReference(binding.referencePaths[0]!);
    }
    const call = target.parentPath;
    if (
      !call?.isCallExpression() ||
      target.listKey !== 'arguments' ||
      target.key !== 0
    )
      continue;
    if (!objectMethod(call, 'assign') || !staticAssignProperties(object, true))
      continue;
    const sources = call.get('arguments').slice(1).map(unwrap);
    if (
      !sources.every(
        (source): source is NodePath<t.ObjectExpression> =>
          source.isObjectExpression() && staticAssignProperties(source, false),
      )
    )
      continue;
    assignmentTargets.set(call.node, object);
    for (const source of sources)
      linkCopy(shapeOf(source.node), shapeOf(object.node));
  }
  for (const object of objects) {
    const shape = shapeOf(object.node);
    for (const property of object.get('properties')) {
      if (property.isSpreadElement()) {
        const source = spreadObject(property.get('argument'));
        if (!source) continue;
        const copied = shapeOf(source.node);
        // Copying a getter can mutate the source before later keys are copied.
        if (copied.hasEffectfulGetter) continue;
        linkCopy(copied, shape);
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
